//! Hourly runs: Task Scheduler on Windows, systemd user timers on Linux. Schedules call
//! files of the installed engine through "current" (scripts/*.vbs, install.sh,
//! scripts/skillarium.sh), the same ones as the clients before 0.9.1: a schedule survives
//! updates and rollbacks in both directions.
#[cfg(unix)]
pub use linux::*;
#[cfg(windows)]
pub use tasks::*;

#[cfg(windows)]
mod tasks {
    use std::fs;

    use regex_lite::Regex;

    use crate::os::{local_time, user_sid};
    use crate::system::{
        At, Failure, Output, Result, format_time, is_file, join, random_id, remove_file, run, system32, temp_dir, variable, without_mark, write_file,
    };
    use crate::{fail, regex};

    #[derive(PartialEq, Debug)]
    struct Action {
        command: String,
        arguments: String,
        folder: String,
    }

    /// The environment names keep tests (and side-by-side installations) off the user's own tasks.
    fn sync_task() -> Result<String> {
        variable("SKILLARIUM_TASK_NAME").map_or_else(|| Ok(format!("AgentSkills-Hourly-{}", user_sid()?)), Ok)
    }

    fn update_task() -> Result<String> {
        variable("SKILLARIUM_UPDATE_TASK").map_or_else(|| Ok(format!("Skillarium-Update-{}", user_sid()?)), Ok)
    }

    fn schtasks(args: &[&str]) -> Result<i32> {
        Ok(run(&system32("schtasks.exe"), args, &[], &[])?.code)
    }

    fn escape_xml(text: &str) -> String {
        text.replace('&', "&#38;").replace('<', "&#60;").replace('>', "&#62;").replace('"', "&#34;")
    }

    fn unescape_xml(text: &str) -> String {
        let replace = |found: &regex_lite::Captures| {
            let code = match &found[1] {
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                "amp" => Some('&'),
                number => {
                    let hex = number.strip_prefix("#x").or(number.strip_prefix("#X")).map(|digits| u32::from_str_radix(digits, 16));
                    hex.unwrap_or_else(|| number[1..].parse()).ok().and_then(char::from_u32)
                }
            };
            code.map_or_else(|| found[0].to_string(), String::from)
        };
        regex!("&(lt|gt|quot|apos|amp|#[0-9]+|#[xX][0-9A-Fa-f]+);").replace_all(text, replace).into_owned()
    }

    fn actions_xml(action: &Action) -> String {
        let folder = match action.folder.as_str() {
            "" => String::new(),
            folder => format!("\n      <WorkingDirectory>{}</WorkingDirectory>", escape_xml(folder)),
        };
        format!(
            r#"<Actions Context="Author">
    <Exec>
      <Command>{}</Command>
      <Arguments>{}</Arguments>{folder}
    </Exec>
  </Actions>"#,
            escape_xml(&action.command),
            escape_xml(&action.arguments)
        )
    }

    fn read_actions(xml: &str) -> Vec<Action> {
        let exec = regex!(r"(?s)<Exec\b[^>]*>(.*?)</Exec>");
        let read = |body: &str| {
            let value = |name: &str| {
                let found = Regex::new(&format!("(?s)<{name}>(.*?)</{name}>")).expect("a valid expression").captures(body).map(|found| unescape_xml(&found[1]));
                found.unwrap_or_default()
            };
            Action { command: value("Command"), arguments: value("Arguments"), folder: value("WorkingDirectory") }
        };
        exec.captures_iter(xml).map(|found| read(&found[1])).collect()
    }

    /// Definition of a task as Task Scheduler stores it; None when there is none. The output of
    /// schtasks /Query is not used: it loses letters outside the console code page.
    fn task_xml(name: &str) -> Result<Option<String>> {
        if schtasks(&["/Query", "/TN", name])? != 0 {
            return Ok(None);
        }
        let file = system32(&format!("Tasks\\{name}"));
        let bytes = fs::read(&file).at(&file)?;
        let text = match bytes.strip_prefix(b"\xff\xfe") {
            Some(rest) => String::from_utf16_lossy(&rest.as_chunks().0.iter().map(|pair| u16::from_le_bytes(*pair)).collect::<Vec<_>>()),
            None => String::from_utf8_lossy(&bytes).into_owned(),
        };
        Ok(Some(without_mark(&text).to_string()))
    }

    fn register_task(name: &str, xml: &str) -> Result<()> {
        let file = join(&temp_dir(), &[&format!("skillarium-task-{}.xml", random_id(8))]);
        let text: Vec<u8> = format!("\u{feff}{xml}").encode_utf16().flat_map(u16::to_le_bytes).collect();
        write_file(&file, text)?;
        let code = schtasks(&["/Create", "/TN", name, "/XML", &file, "/F"]);
        remove_file(&file)?;
        match code? {
            0 => Ok(()),
            code => fail!("Task Scheduler refused the task {name} (exit {code})."),
        }
    }

    /// The same definition New-ScheduledTask* of PowerShell gave the clients before 0.9.1.
    fn create_task(name: &str, description: &str, action: &Action, delay_minutes: i64, limit_minutes: i64) -> Result<()> {
        let xml = format!(
            r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>{}</Description>
  </RegistrationInfo>
  <Triggers>
    <TimeTrigger>
      <Repetition>
        <Interval>PT1H</Interval>
        <StopAtDurationEnd>true</StopAtDurationEnd>
      </Repetition>
      <StartBoundary>{}</StartBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>{}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <ExecutionTimeLimit>PT{limit_minutes}M</ExecutionTimeLimit>
    <IdleSettings>
      <Duration>PT10M</Duration>
      <WaitTimeout>PT1H</WaitTimeout>
      <StopOnIdleEnd>true</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <UseUnifiedSchedulingEngine>true</UseUnifiedSchedulingEngine>
  </Settings>
  {}
</Task>
"#,
            escape_xml(description),
            format_time(local_time() + delay_minutes * 60),
            user_sid()?,
            actions_xml(action)
        );
        register_task(name, &xml)
    }

    /// Points an existing task at this action, keeping its schedule, account and settings.
    fn move_task(name: &str, action: &Action) -> Result<bool> {
        let Some(xml) = task_xml(name)? else { return Ok(false) };
        if read_actions(&xml) == std::slice::from_ref(action) {
            return Ok(false);
        }
        let changed = regex!(r"(?s)<Actions\b.*</Actions>").replace(&xml, regex_lite::NoExpand(&actions_xml(action))).into_owned();
        register_task(name, &changed)?;
        Ok(true)
    }

    fn hidden_action(launcher: &str, folder: &str, argument: &str) -> Result<Action> {
        let host = system32("wscript.exe");
        if !is_file(&host) {
            fail!("Windows Script Host is required for background synchronization.");
        }
        let argument = if argument.is_empty() { String::new() } else { format!(" \"{argument}\"") };
        Ok(Action { command: host, arguments: format!("//B //NoLogo \"{launcher}\"{argument}"), folder: folder.to_string() })
    }

    /// An engine without the hidden launcher (before 0.1.5, after a rollback) runs PowerShell itself.
    fn update_action(home: &str) -> Result<Action> {
        let launcher = join(home, &["current", "scripts", "update-hidden.vbs"]);
        if is_file(&launcher) {
            return hidden_action(&launcher, home, "");
        }
        let script = join(home, &["current", "scripts", "skillarium.ps1"]);
        Ok(Action {
            command: system32("WindowsPowerShell\\v1.0\\powershell.exe"),
            arguments: format!("-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File \"{script}\" self-update"),
            folder: String::new(),
        })
    }

    /// library: passed on when it is not a connected one; the connected ones come from the configuration.
    fn sync_action(engine: &str, library: &str) -> Result<Action> {
        hidden_action(&join(engine, &["scripts", "sync-hidden.vbs"]), engine, library)
    }

    pub fn install_sync(output: &dyn Output, engine: &str, library: &str) -> Result<()> {
        let name = sync_task()?;
        create_task(&name, "Synchronize personal agent skills hourly while logged in.", &sync_action(engine, library)?, 60, 5)?;
        output.out(&format!("Installed: {name}"));
        Ok(())
    }

    /// Moves an existing schedule to this engine without changing its times; a missing one stays missing.
    pub fn repair_sync(_: &dyn Output, engine: &str) -> Result<()> {
        move_task(&sync_task()?, &sync_action(engine, "")?).map(drop)
    }

    pub fn uninstall_sync(output: &dyn Output) -> Result<()> {
        let name = sync_task()?;
        if schtasks(&["/Query", "/TN", &name])? == 0 && schtasks(&["/Delete", "/TN", &name, "/F"])? != 0 {
            return Err(Failure::new(format!("Task Scheduler did not remove the task {name}.")));
        }
        output.out("Hourly synchronization removed. Skills and links were kept.");
        Ok(())
    }

    /// Hourly self-update for machines without the app (the app updates itself and its engine).
    pub fn install_updates(output: &dyn Output, home: &str) -> Result<()> {
        let name = update_task()?;
        create_task(&name, "Update the Skillarium engine hourly.", &update_action(home)?, 30, 15)?;
        output.out(&format!("Hourly Skillarium self-update enabled: {name}"));
        Ok(())
    }

    pub fn uninstall_updates(output: &dyn Output) -> Result<()> {
        let name = update_task()?;
        if schtasks(&["/Query", "/TN", &name])? == 0 {
            schtasks(&["/Delete", "/TN", &name, "/F"])?;
        }
        output.out("Skillarium self-update disabled.");
        Ok(())
    }

    /// After a self-update or rollback the task follows the installed engine: a task of an old
    /// engine moves to the hidden launcher, and back when a rollback installs an engine without it.
    pub fn repair_updates(output: &dyn Output, home: &str) -> Result<()> {
        let name = update_task()?;
        let action = update_action(home)?;
        if move_task(&name, &action)? {
            output.out(&if action.command.ends_with("wscript.exe") {
                format!("Self-update task now runs hidden: {name}")
            } else {
                format!("Self-update task runs PowerShell directly for this engine: {name}")
            });
        }
        Ok(())
    }

    #[test]
    fn actions_of_a_task() {
        let action = Action { command: "w.exe".into(), arguments: "\"C:\\Папка & <x>\"".into(), folder: "C:\\it's".into() };
        assert_eq!(read_actions(&actions_xml(&action)), [action]);
        let found = read_actions("<Actions><Exec><Command>w.exe</Command><Arguments>&quot;C:\\Папка &amp; x&#34;&#x41;&#xZ;</Arguments></Exec></Actions>");
        assert_eq!(found, [Action { command: "w.exe".into(), arguments: "\"C:\\Папка & x\"A&#xZ;".into(), folder: String::new() }]);
    }
}

#[cfg(unix)]
mod linux {
    use std::fs;

    use crate::fail;
    use crate::system::{At, Output, Result, Silent, create_folder, exists, is_file, join, read_text, run, write_file, xdg_folder};

    const SYNC_MARKER: &str = "# Managed by agent-skills";
    const UPDATE_MARKER: &str = "# Managed by Skillarium self-update";

    fn unit_file(unit: &str) -> String {
        join(&xdg_folder("XDG_CONFIG_HOME", &[".config"]), &["systemd", "user", unit])
    }

    /// A value for a systemd unit line: quoted, with \, ", % and $ escaped.
    fn unit_quote(value: &str) -> String {
        format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\"").replace('%', "%%").replace('$', "$$"))
    }

    fn is_managed(file: &str, marker: &str) -> bool {
        is_file(file) && read_text(file).is_ok_and(|text| text.lines().next() == Some(marker))
    }

    fn systemctl(output: &dyn Output, args: &[&str]) -> Result<()> {
        let result = run("systemctl", &[&["--user"], args].concat(), &[], &[])?;
        let words = String::from_utf8_lossy(&[result.stdout, result.stderr].concat()).trim().to_string();
        if !words.is_empty() {
            output.err(&words);
        }
        if result.code != 0 {
            fail!("systemctl --user {} failed (exit {}).", args[0], result.code);
        }
        Ok(())
    }

    fn install_timer(output: &dyn Output, name: &str, marker: &str, service: &str, timer: &str) -> Result<()> {
        let units = [(unit_file(&format!("{name}.service")), service), (unit_file(&format!("{name}.timer")), timer)];
        for (file, _) in &units {
            if exists(file) && !is_managed(file, marker) {
                fail!("Existing unmanaged unit preserved: {file}");
            }
        }
        create_folder(&unit_file(""))?;
        for (file, text) in &units {
            write_file(file, format!("{marker}\n{text}"))?;
        }
        systemctl(output, &["daemon-reload"])?;
        systemctl(output, &["enable", "--now", &format!("{name}.timer")])
    }

    fn remove_units(name: &str, marker: &str) -> Result<()> {
        for unit in ["service", "timer"] {
            let file = unit_file(&format!("{name}.{unit}"));
            if is_managed(&file, marker) {
                fs::remove_file(&file).at(&file)?;
            }
        }
        Ok(())
    }

    /// library: passed on when it is not a connected one; the connected ones come from the configuration.
    fn sync_service(engine: &str, library: &str) -> String {
        let library = if library.is_empty() { String::new() } else { format!(" --library {}", unit_quote(library)) };
        format!(
            "[Unit]
Description=Synchronize personal agent skills
[Service]
Type=oneshot
ExecStart=/usr/bin/bash {}{library} --sync-only
TimeoutStartSec=5min
",
            unit_quote(&join(engine, &["install.sh"]))
        )
    }

    const SYNC_TIMER: &str = "[Unit]
Description=Synchronize personal agent skills every hour
[Timer]
OnCalendar=hourly
Persistent=true
RandomizedDelaySec=2min
[Install]
WantedBy=timers.target
";

    const UPDATE_TIMER: &str = "[Unit]
Description=Update the Skillarium engine hourly
[Timer]
OnCalendar=hourly
Persistent=true
RandomizedDelaySec=15min
[Install]
WantedBy=timers.target
";

    pub fn install_sync(output: &dyn Output, engine: &str, library: &str) -> Result<()> {
        install_timer(output, "agent-skills", SYNC_MARKER, &sync_service(engine, library), SYNC_TIMER)?;
        output.out("Installed. Inspect: systemctl --user status agent-skills.timer");
        Ok(())
    }

    /// Moves an existing schedule to this engine without changing its times; a missing one stays missing.
    pub fn repair_sync(output: &dyn Output, engine: &str) -> Result<()> {
        let service = unit_file("agent-skills.service");
        let text = format!("{SYNC_MARKER}\n{}", sync_service(engine, ""));
        if !is_managed(&service, SYNC_MARKER) || read_text(&service)? == text {
            return Ok(());
        }
        write_file(&service, text)?;
        systemctl(output, &["daemon-reload"])?;
        output.out(&format!("Hourly sync now runs {engine}"));
        Ok(())
    }

    pub fn uninstall_sync(output: &dyn Output) -> Result<()> {
        systemctl(output, &["disable", "--now", "agent-skills.timer"])?;
        remove_units("agent-skills", SYNC_MARKER)?;
        systemctl(output, &["daemon-reload"])?;
        output.out("Hourly synchronization removed. Skills and links were kept.");
        Ok(())
    }

    /// Hourly self-update for machines without the app (the app updates itself and its engine).
    pub fn install_updates(output: &dyn Output, home: &str) -> Result<()> {
        let service = format!(
            "[Unit]
Description=Update the Skillarium engine
[Service]
Type=oneshot
Environment={}
ExecStart=/usr/bin/bash {} self-update
TimeoutStartSec=10min
",
            unit_quote(&format!("SKILLARIUM_HOME={home}")),
            unit_quote(&join(home, &["current", "scripts", "skillarium.sh"]))
        );
        install_timer(output, "skillarium-update", UPDATE_MARKER, &service, UPDATE_TIMER)?;
        output.out("Hourly Skillarium self-update enabled: systemctl --user status skillarium-update.timer");
        Ok(())
    }

    pub fn uninstall_updates(output: &dyn Output) -> Result<()> {
        // There may be no timer, or no systemd at all.
        let _ = systemctl(&Silent, &["disable", "--now", "skillarium-update.timer"]);
        remove_units("skillarium-update", UPDATE_MARKER)?;
        let _ = systemctl(&Silent, &["daemon-reload"]);
        output.out("Skillarium self-update disabled.");
        Ok(())
    }

    /// The timer calls the launcher of whatever engine is current.
    pub fn repair_updates(_: &dyn Output, _: &str) -> Result<()> {
        Ok(())
    }

    #[test]
    fn values_of_a_unit() {
        assert_eq!(unit_quote("/a b/\"c\"\\50%$x"), r#""/a b/\"c\"\\50%%$$x""#);
    }
}
