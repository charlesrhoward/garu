// The shared fixture suite exercises the built CLI with isolated profiles and a POSIX gh stub.
#[cfg(unix)]
#[test]
fn offline_cli_contract() {
    let status = std::process::Command::new("python3")
        .args(["tests/regressions.py", env!("CARGO_BIN_EXE_standup")])
        .status()
        .expect("python3 is required for CLI fixtures");
    assert!(status.success());
}
