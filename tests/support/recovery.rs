use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Command, Stdio},
};

/// Wait for each reply, then kill the CLI with stdin still open to simulate a crash.
pub(super) fn crash_demo_session(profile: &Path, commands: &[(&str, Value)]) {
    let mut child = Command::new(env!("CARGO_BIN_EXE_chronoscope"))
        .args(["--demo-data", "--data-dir"])
        .arg(profile)
        .arg("session")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    let mut output = BufReader::new(child.stdout.take().unwrap());
    for (command, args) in commands {
        writeln!(input, "{}", json!({"command":command,"args":args})).unwrap();
        input.flush().unwrap();
        let mut line = String::new();
        output.read_line(&mut line).unwrap();
        let reply: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(reply["ok"], true, "{command}: {reply}");
    }
    child.kill().unwrap();
    child.wait().unwrap();
}
