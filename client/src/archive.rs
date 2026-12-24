//! Archives in memory: tar (the engine on Linux, `git archive`) and zip (the engine on Windows).
use std::fs;
use std::io::Read;

use flate2::read::{DeflateDecoder, GzDecoder};

use crate::fail;
use crate::system::{At, Failure, Result, create_folder, is_inside, join, parent, resolve_from, same_path, write_file};

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Kind {
    File,
    Folder,
    Other,
}

#[derive(Debug)]
pub struct ArchiveFile {
    pub name: String,
    pub kind: Kind,
    pub executable: bool,
    pub data: Vec<u8>,
}

fn broken() -> Failure {
    Failure::new("Broken archive.")
}

fn text(field: &[u8]) -> String {
    let end = field.iter().position(|byte| *byte == 0).unwrap_or(field.len());
    String::from_utf8_lossy(&field[..end]).into_owned()
}

fn octal(field: &[u8]) -> Result<usize> {
    let text = text(field);
    let digits = text.trim();
    if digits.is_empty() { Ok(0) } else { usize::from_str_radix(digits, 8).map_err(|_| broken()) }
}

/// The path of a pax header: records "<length> path=<value>\n".
fn pax_path(mut data: &[u8]) -> Option<String> {
    while let Some(space) = data.iter().position(|byte| *byte == b' ') {
        let length: usize = std::str::from_utf8(&data[..space]).ok()?.parse().ok()?;
        let record = String::from_utf8_lossy(data.get(space + 1..length.checked_sub(1)?)?);
        if let Some(path) = record.strip_prefix("path=") {
            return Some(path.to_string());
        }
        data = &data[length..];
    }
    None
}

/// Entries of a tar archive, with long names of the pax and GNU formats.
pub fn read_tar(archive: &[u8]) -> Result<Vec<ArchiveFile>> {
    let mut files = Vec::new();
    let mut long_name = None;
    let mut rest = archive;
    while let Some(header) = rest.get(..512).filter(|header| header[0] != 0) {
        let size = octal(&header[124..136])?;
        let data = rest.get(512..512 + size).ok_or_else(broken)?;
        rest = rest.get(512 + size.div_ceil(512) * 512..).unwrap_or_default();
        let kind = match header[156] {
            b'x' => {
                long_name = pax_path(data).or(long_name);
                continue;
            }
            b'L' => {
                long_name = Some(text(data));
                continue;
            }
            b'g' => continue,
            b'5' => Kind::Folder,
            0 | b'0' => Kind::File,
            _ => Kind::Other,
        };
        let prefix = if &header[257..262] == b"ustar" { text(&header[345..500]) } else { String::new() };
        let short = text(&header[..100]);
        let name = long_name.take().unwrap_or_else(|| if prefix.is_empty() { short } else { format!("{prefix}/{short}") });
        files.push(ArchiveFile { name, kind, executable: octal(&header[100..108])? & 0o111 != 0, data: data.to_vec() });
    }
    Ok(files)
}

pub fn read_tar_gz(archive: &[u8]) -> Result<Vec<ArchiveFile>> {
    let mut data = Vec::new();
    GzDecoder::new(archive).read_to_end(&mut data).map_err(|_| broken())?;
    read_tar(&data)
}

/// Entries of a zip archive, read through its central directory.
pub fn read_zip(archive: &[u8]) -> Result<Vec<ArchiveFile>> {
    let number = |at: usize, bytes: usize| -> Result<usize> {
        let field = archive.get(at..at + bytes).ok_or_else(broken)?;
        Ok(field.iter().rev().fold(0, |value, byte| value << 8 | usize::from(*byte)))
    };
    let end = archive.windows(4).rposition(|bytes| bytes == b"PK\x05\x06").ok_or_else(broken)?;
    let mut at = number(end + 16, 4)?;
    let mut files = Vec::new();
    for _ in 0..number(end + 10, 2)? {
        if number(at, 4)? != 0x0201_4b50 {
            return Err(broken());
        }
        let (method, packed, name_length) = (number(at + 10, 2)?, number(at + 20, 4)?, number(at + 28, 2)?);
        let name = String::from_utf8_lossy(archive.get(at + 46..at + 46 + name_length).ok_or_else(broken)?).into_owned();
        let executable = number(at + 38, 4)? >> 16 & 0o111 != 0;
        let local = number(at + 42, 4)?;
        at += 46 + name_length + number(at + 30, 2)? + number(at + 32, 2)?;
        let start = local + 30 + number(local + 26, 2)? + number(local + 28, 2)?;
        let raw = archive.get(start..start + packed).ok_or_else(broken)?;
        let mut data = Vec::new();
        match method {
            0 => data.extend(raw),
            8 => drop(DeflateDecoder::new(raw).read_to_end(&mut data).map_err(|_| broken())?),
            _ => fail!("Unsupported archive."),
        }
        let kind = if name.ends_with('/') { Kind::Folder } else { Kind::File };
        files.push(ArchiveFile { name, kind, executable, data });
    }
    Ok(files)
}

/// Writes the files of an archive into a new folder; paths that leave it are refused.
pub fn unpack(files: &[ArchiveFile], folder: &str) -> Result<()> {
    for file in files {
        let target = resolve_from(folder, &file.name);
        if !same_path(&target, folder) && !is_inside(folder, &target) {
            fail!("Unsafe path in an archive: {}", file.name);
        }
        match file.kind {
            Kind::Folder => create_folder(&target)?,
            Kind::Other => fail!("Unsupported entry in an archive: {}", file.name),
            Kind::File => {
                create_folder(&parent(&target))?;
                write_file(&target, &file.data)?;
                set_executable(&target, file.executable)?;
            }
        }
    }
    Ok(())
}

#[cfg(unix)]
pub fn set_executable(file: &str, executable: bool) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(file, fs::Permissions::from_mode(if executable { 0o755 } else { 0o644 })).at(file)
}

#[cfg(windows)]
pub fn set_executable(file: &str, _: bool) -> Result<()> {
    fs::metadata(file).at(file).map(drop)
}

/// Content of a small text file inside an unpacked folder, trimmed; None without it.
pub fn read_mark(folder: &str, name: &str) -> Option<String> {
    let text = fs::read_to_string(join(folder, &[name])).ok()?;
    Some(text.trim().to_string()).filter(|text| !text.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::system::{Disposable, is_present, random_id, read_text, temp_dir};

    fn header(name: &str, size: usize, kind: u8) -> Vec<u8> {
        let mut block = vec![0; 512];
        for (at, field) in [(0, name.to_string()), (100, "0000755".into()), (124, format!("{size:011o}")), (257, "ustar".into())] {
            block[at..at + field.len()].copy_from_slice(field.as_bytes());
        }
        block[156] = kind;
        block
    }

    fn padded(text: &str) -> Vec<u8> {
        let mut data = text.as_bytes().to_vec();
        data.resize(data.len().div_ceil(512) * 512, 0);
        data
    }

    #[test]
    fn tar_entries_with_long_and_pax_names() {
        let long = format!("{}/файл.md", "d".repeat(150));
        let record = format!(" path={long}\n");
        let record = format!("{}{record}", record.len() + 3);
        let archive = [header("x", record.len(), b'x'), padded(&record), header("short", 2, b'0'), padded("hi"),
            header("L", long.len(), b'L'), padded(&long), header("short", 0, b'5'), header("last", 1, b'2'), padded("?"), vec![0; 1024]].concat();
        let files = read_tar(&archive).unwrap();
        let shown: Vec<_> = files.iter().map(|file| (file.name.as_str(), file.kind, file.executable, file.data.as_slice())).collect();
        assert_eq!(shown, [(&*long, Kind::File, true, &b"hi"[..]), (&*long, Kind::Folder, true, b""), ("last", Kind::Other, true, b"?")]);
        assert!(read_tar(&archive[..600]).is_err());
    }

    #[test]
    fn a_zip_of_the_released_engine() {
        let archive = fs::read(concat!(env!("CARGO_MANIFEST_DIR"), "/../tests/fixtures/skillarium-engine-0.9.0.zip")).unwrap();
        let files = read_zip(&archive).unwrap();
        assert_eq!(files.len(), 40);
        assert_eq!(files.iter().find(|file| file.name == "VERSION").unwrap().data, b"0.9.0\n");
        assert!(files.iter().any(|file| file.name == "install.sh" && file.executable));
        assert!(read_zip(&archive[..archive.len() / 2]).is_err());
    }

    #[test]
    fn files_stay_in_their_folder() {
        let root = Disposable(join(&temp_dir(), &[&format!("skillarium unpack {}", random_id(4))]));
        let folder = join(&root.0, &["engine"]);
        let file = |name: &str| ArchiveFile { name: name.into(), kind: Kind::File, executable: false, data: b"x".to_vec() };
        unpack(&[file("a/b.txt")], &folder).unwrap();
        assert_eq!(read_text(&join(&folder, &["a", "b.txt"])).unwrap(), "x");
        for name in ["../out.txt", "a/../../out.txt", "../engine2/out.txt"] {
            assert!(unpack(&[file(name)], &folder).unwrap_err().message.contains("Unsafe path"), "{name}");
        }
        assert!(!is_present(&join(&root.0, &["out.txt"])));
    }
}
