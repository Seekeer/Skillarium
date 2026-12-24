//! What only Windows has: junctions, exclusive files, the console, owners of folders and the
//! proxy of the system. Every call of the Windows API is here.
use std::ffi::c_void;
use std::fs::{File, OpenOptions};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::AsRawHandle;
use std::ptr::{null, null_mut};
use std::{fs, io, mem};

use windows_sys::Win32::Foundation::{CloseHandle, ERROR_SHARING_VIOLATION, GlobalFree, HANDLE, LocalFree};
use windows_sys::Win32::Networking::WinHttp::{
    WINHTTP_ACCESS_TYPE_NAMED_PROXY, WINHTTP_ACCESS_TYPE_NO_PROXY, WINHTTP_AUTOPROXY_CONFIG_URL, WINHTTP_AUTOPROXY_OPTIONS,
    WINHTTP_CURRENT_USER_IE_PROXY_CONFIG, WINHTTP_PROXY_INFO, WinHttpCloseHandle, WinHttpGetIEProxyConfigForCurrentUser,
    WinHttpGetProxyForUrl, WinHttpOpen, WinHttpSetTimeouts,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, GetNamedSecurityInfoW, SE_FILE_OBJECT, SetNamedSecurityInfoW,
};
use windows_sys::Win32::Security::{
    GetTokenInformation, IsWellKnownSid, OWNER_SECURITY_INFORMATION, PSID, TOKEN_ELEVATION, TOKEN_QUERY, TOKEN_USER, TokenElevation, TokenUser,
    WinBuiltinAdministratorsSid,
};
use windows_sys::Win32::Storage::FileSystem::{FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT};
use windows_sys::Win32::System::Console::{GetConsoleMode, ReadConsoleW, SetConsoleMode};
use windows_sys::Win32::System::Diagnostics::Debug::{SEM_FAILCRITICALERRORS, SEM_NOGPFAULTERRORBOX, SEM_NOOPENFILEERRORBOX, SetErrorMode};
use windows_sys::Win32::System::IO::DeviceIoControl;
use windows_sys::Win32::System::Ioctl::FSCTL_SET_REPARSE_POINT;
use windows_sys::Win32::System::SystemInformation::GetLocalTime;
use windows_sys::Win32::System::SystemServices::IO_REPARSE_TAG_MOUNT_POINT;
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

use crate::system::{At, Failure, Result};

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

/// Text of the system; "" for none.
fn text(pointer: *const u16) -> String {
    if pointer.is_null() {
        return String::new();
    }
    // SAFETY: the system gives texts that end with a zero.
    unsafe {
        let length = (0..).take_while(|&at| *pointer.add(at) != 0).count();
        String::from_utf16_lossy(std::slice::from_raw_parts(pointer, length))
    }
}

/// Failures come back as errors instead of windows of the system: in a hidden scheduled run
/// nobody sees such a window, and the run would wait for it until it is killed.
pub fn silence_error_windows() {
    // SAFETY: a setting of this process; programs it starts inherit it.
    unsafe { SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX) };
}

/// Opens a file nobody else has open (FileShare.None in .NET), or returns None.
pub fn open_exclusive(file: &str) -> Result<Option<File>> {
    match OpenOptions::new().read(true).write(true).create(true).truncate(false).share_mode(0).open(file) {
        Ok(file) => Ok(Some(file)),
        Err(error) if error.raw_os_error() == Some(ERROR_SHARING_VIOLATION as i32) => Ok(None),
        Err(error) => Err(error).at(file),
    }
}

/// A junction: it needs no privileges, unlike a symbolic link.
pub fn create_link(link: &str, target: &str) -> io::Result<()> {
    fs::create_dir(link)?;
    let result = set_junction(link, target);
    if result.is_err() {
        let _ = fs::remove_dir(link);
    }
    result
}

fn set_junction(link: &str, target: &str) -> io::Result<()> {
    let shown = wide(target);
    let real = wide(&match target.strip_prefix("\\\\") {
        Some(share) => format!("\\??\\UNC\\{share}"),
        None => format!("\\??\\{target}"),
    });
    // REPARSE_DATA_BUFFER of a mount point: a tag, the length of the rest, then offsets and
    // lengths (without the zeros) of both names in bytes, then the names.
    let bytes = |names: &[u16]| (names.len() * 2) as u16;
    let mut data: Vec<u16> = vec![0, 0, 8 + bytes(&real) + bytes(&shown), 0, 0, bytes(&real) - 2, bytes(&real), bytes(&shown) - 2];
    data[0] = IO_REPARSE_TAG_MOUNT_POINT as u16;
    data[1] = (IO_REPARSE_TAG_MOUNT_POINT >> 16) as u16;
    data.extend(real);
    data.extend(shown);
    let folder = OpenOptions::new().write(true).custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT).open(link)?;
    let mut returned = 0;
    // SAFETY: an open handle, and a buffer that lives through the call with its true length.
    let done = unsafe {
        DeviceIoControl(folder.as_raw_handle(), FSCTL_SET_REPARSE_POINT, data.as_ptr().cast(), (data.len() * 2) as u32, null_mut(), 0, &mut returned, null_mut())
    };
    if done == 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
}

pub fn remove_link(link: &str) -> io::Result<()> {
    fs::remove_dir(link).or_else(|_| fs::remove_file(link))
}

/// Seconds since 1970 as the clock on the wall shows them.
pub fn local_time() -> i64 {
    let mut time = unsafe { mem::zeroed() };
    // SAFETY: the structure is ours.
    unsafe { GetLocalTime(&mut time) };
    // Days up to a date: the reverse of date_of in system.rs.
    let (year, month, day) = (i64::from(time.wYear), i64::from(time.wMonth), i64::from(time.wDay));
    let year = if month <= 2 { year - 1 } else { year };
    let months = if month > 2 { month - 3 } else { month + 9 };
    let days = 365 * year + year / 4 - year / 100 + year / 400 + (153 * months + 2) / 5 + day - 1 - 719_468;
    days * 86_400 + i64::from(time.wHour) * 3600 + i64::from(time.wMinute) * 60 + i64::from(time.wSecond)
}

// --- The console -----------------------------------------------------------------

/// The keyboard without echo; the console gets its mode back afterwards.
pub struct Keyboard {
    console: File,
    mode: u32,
}

impl Keyboard {
    /// The console itself, also when standard input is something else.
    pub fn open() -> io::Result<Self> {
        let console = OpenOptions::new().read(true).write(true).open("CONIN$")?;
        let mut mode = 0;
        // SAFETY: an open handle.
        if unsafe { GetConsoleMode(console.as_raw_handle(), &mut mode) } == 0 || unsafe { SetConsoleMode(console.as_raw_handle(), 0) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self { console, mode })
    }

    pub fn read(&mut self) -> io::Result<Option<char>> {
        let mut units = Vec::new();
        loop {
            let (mut unit, mut count) = (0u16, 0);
            // SAFETY: an open handle and room for the one letter asked for.
            if unsafe { ReadConsoleW(self.console.as_raw_handle(), (&raw mut unit).cast(), 1, &mut count, null()) } == 0 {
                return Err(io::Error::last_os_error());
            }
            if count == 0 {
                return Ok(None);
            }
            units.push(unit);
            match char::decode_utf16(units.iter().copied()).next() {
                Some(Ok(letter)) => return Ok(Some(letter)),
                _ if units.len() == 2 => return Ok(Some(char::REPLACEMENT_CHARACTER)),
                _ => {}
            }
        }
    }
}

impl Drop for Keyboard {
    fn drop(&mut self) {
        // SAFETY: an open handle.
        unsafe { SetConsoleMode(self.console.as_raw_handle(), self.mode) };
    }
}

// --- The user ----------------------------------------------------------------------

/// Data the system gives about this process, at most this many bytes: about some classes it
/// answers only when asked for exactly their size. Aligned for structures with pointers.
fn token_information(class: i32, size: usize) -> io::Result<Vec<u64>> {
    let mut token: HANDLE = null_mut();
    // SAFETY: the token is closed below; the buffer is as long as the call is told.
    unsafe {
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut data = vec![0u64; size.div_ceil(8)];
        let mut length = 0;
        let done = GetTokenInformation(token, class, data.as_mut_ptr().cast(), size as u32, &mut length);
        let result = if done == 0 { Err(io::Error::last_os_error()) } else { Ok(data) };
        CloseHandle(token);
        result
    }
}

fn with_user_sid<T>(action: impl FnOnce(PSID) -> T) -> io::Result<T> {
    let data = token_information(TokenUser, 512)?;
    // SAFETY: the system filled in a TOKEN_USER; its pointer leads into the same buffer.
    Ok(action(unsafe { (*data.as_ptr().cast::<TOKEN_USER>()).User.Sid }))
}

/// S-1-5-21-…
pub fn user_sid() -> Result<String> {
    let mut pointer = null_mut();
    // SAFETY: a valid SID; the text is freed with the function its documentation names.
    let sid = with_user_sid(|sid| unsafe {
        ConvertSidToStringSidW(sid, &mut pointer);
        let sid = text(pointer);
        LocalFree(pointer.cast());
        sid
    });
    sid.ok().filter(|sid| !sid.is_empty()).ok_or_else(|| Failure::new("Cannot read the identity of the current user."))
}

/// Run as administrator.
pub fn is_elevated() -> io::Result<bool> {
    let data = token_information(TokenElevation, size_of::<TOKEN_ELEVATION>())?;
    // SAFETY: the system filled in a TOKEN_ELEVATION.
    Ok(unsafe { (*data.as_ptr().cast::<TOKEN_ELEVATION>()).TokenIsElevated != 0 })
}

/// Makes this user the owner of a folder of the Administrators group; false: it is not theirs.
/// Only the owner is written; the access rules stay as they are.
pub fn take_from_administrators(folder: &str) -> io::Result<bool> {
    let name = wide(folder);
    let (mut owner, mut descriptor): (PSID, *mut c_void) = (null_mut(), null_mut());
    let failure = |code: u32| if code == 0 { Ok(()) } else { Err(io::Error::from_raw_os_error(code as i32)) };
    // SAFETY: owner leads into the descriptor, which is freed after its last use.
    let is_theirs = unsafe {
        failure(GetNamedSecurityInfoW(name.as_ptr(), SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION, &mut owner, null_mut(), null_mut(), null_mut(), &mut descriptor))?;
        let is_theirs = IsWellKnownSid(owner, WinBuiltinAdministratorsSid) != 0;
        LocalFree(descriptor);
        is_theirs
    };
    if is_theirs {
        // SAFETY: a valid name and a valid SID.
        failure(with_user_sid(|sid| unsafe {
            SetNamedSecurityInfoW(name.as_ptr(), SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION, sid, null_mut(), null(), null())
        })?)?;
    }
    Ok(is_theirs)
}

// --- The proxy -----------------------------------------------------------------------

/// The proxy of the Windows settings.
#[derive(Default, Debug)]
pub struct SystemProxy {
    /// "host:port", or "http=host:port;https=host:port"; "" for none.
    pub servers: String,
    /// Hosts reached directly, separated by ";".
    pub direct: String,
}

/// Takes a text the system allocated.
fn take(pointer: *mut u16) -> String {
    let value = text(pointer);
    // SAFETY: WinHTTP leaves these texts to its caller, to be freed so.
    unsafe { GlobalFree(pointer.cast()) };
    value
}

pub fn system_proxy(url: &str) -> SystemProxy {
    let mut config = WINHTTP_CURRENT_USER_IE_PROXY_CONFIG::default();
    // SAFETY: the structure is ours.
    if unsafe { WinHttpGetIEProxyConfigForCurrentUser(&mut config) } == 0 {
        return SystemProxy::default();
    }
    let script = take(config.lpszAutoConfigUrl);
    let settings = SystemProxy { servers: take(config.lpszProxy), direct: take(config.lpszProxyBypass) };
    if script.is_empty() { settings } else { ask_script(&script, url).unwrap_or(settings) }
}

/// Lets the system run its proxy script (PAC); None when it cannot be read or run.
fn ask_script(script: &str, url: &str) -> Option<SystemProxy> {
    let (script, url) = (wide(script), wide(url));
    let mut options = WINHTTP_AUTOPROXY_OPTIONS {
        dwFlags: WINHTTP_AUTOPROXY_CONFIG_URL,
        lpszAutoConfigUrl: script.as_ptr(),
        fAutoLogonIfChallenged: 1,
        ..Default::default()
    };
    let mut answer = WINHTTP_PROXY_INFO::default();
    // SAFETY: the texts live through the calls; the session is closed.
    let done = unsafe {
        let session = WinHttpOpen(wide("skillarium").as_ptr(), WINHTTP_ACCESS_TYPE_NO_PROXY, null(), null(), 0);
        if session.is_null() {
            return None;
        }
        WinHttpSetTimeouts(session, 5000, 5000, 5000, 5000);
        let done = WinHttpGetProxyForUrl(session, url.as_ptr(), &mut options, &mut answer);
        WinHttpCloseHandle(session);
        done
    };
    if done == 0 {
        return None;
    }
    let found = SystemProxy { servers: take(answer.lpszProxy), direct: take(answer.lpszProxyBypass) };
    Some(if answer.dwAccessType == WINHTTP_ACCESS_TYPE_NAMED_PROXY { found } else { SystemProxy::default() })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::system::{self, Disposable, join, random_id, temp_dir};

    #[test]
    fn local_time_is_close_to_utc() {
        assert!((local_time() - system::now()).abs() <= 14 * 3600 + 2);
    }

    #[test]
    fn a_junction_leads_to_its_folder_and_goes_without_it() {
        let root = Disposable(join(&temp_dir(), &[&format!("skillarium связи {}", random_id(4))]));
        let (target, link) = (join(&root.0, &["target папка"]), join(&root.0, &["link"]));
        system::create_folder(&target).unwrap();
        system::write_file(&join(&target, &["a.txt"]), "a").unwrap();
        create_link(&link, &target).unwrap();
        assert!(system::is_link(&link) && system::is_file(&join(&link, &["a.txt"])));
        assert_eq!(system::text_of(&fs::read_link(&link).unwrap()), target);
        remove_link(&link).unwrap();
        assert!(!system::is_present(&link) && system::is_file(&join(&target, &["a.txt"])));
    }

    #[test]
    fn the_user_and_the_owner_of_a_folder() {
        assert!(user_sid().unwrap().starts_with("S-1-5-"));
        is_elevated().unwrap();
        let folder = Disposable(join(&temp_dir(), &[&format!("skillarium owner {}", random_id(4))]));
        system::create_folder(&folder.0).unwrap();
        // An elevated run may create it for the group; after the call it is never the group's.
        take_from_administrators(&folder.0).unwrap();
        assert!(!take_from_administrators(&folder.0).unwrap());
    }

    #[test]
    fn a_proxy_script_that_cannot_be_read_gives_no_answer() {
        assert!(ask_script("http://127.0.0.1:9/proxy.pac", "http://127.0.0.1:9/").is_none());
    }
}
