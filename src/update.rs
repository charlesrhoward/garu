use std::{
    fmt::Write as _,
    fs,
    io::Write as _,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};

use anyhow::{Context, Result, bail, ensure};
use sha2::{Digest, Sha256};

const RELEASE_ORIGIN: &str = "https://garu-releases.hvm-strategies.workers.dev";
const VERSION: &str = env!("CARGO_PKG_VERSION");

fn current_target() -> Option<&'static str> {
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        Some("aarch64-apple-darwin")
    }
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    {
        Some("x86_64-apple-darwin")
    }
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    {
        Some("aarch64-unknown-linux-musl")
    }
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        Some("x86_64-unknown-linux-musl")
    }
    #[cfg(not(any(
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "macos", target_arch = "x86_64"),
        all(target_os = "linux", target_arch = "aarch64"),
        all(target_os = "linux", target_arch = "x86_64"),
    )))]
    {
        None
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut hex = String::with_capacity(64);
    for byte in digest {
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

fn parse_digest(script: &str, target: &str) -> Option<String> {
    let needle = format!("target={target}; digest=");
    script.lines().find_map(|line| {
        let rest = line.split_once(&needle)?.1;
        let digest = rest.split_whitespace().next()?.trim_end_matches(';');
        (digest.len() == 64
            && digest
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
        .then(|| digest.to_owned())
    })
}

fn executable_path() -> Result<PathBuf> {
    let exe = std::env::current_exe().context("Cannot locate current garu executable")?;
    fs::canonicalize(&exe)
        .with_context(|| format!("Cannot resolve current executable {}", exe.display()))
}

fn install_binary(exe: &Path, bytes: &[u8]) -> Result<()> {
    let parent = exe
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .context("Cannot determine installation directory")?;
    let mut temp = tempfile::NamedTempFile::new_in(parent)
        .with_context(|| format!("Cannot create temporary file in {}", parent.display()))?;
    temp.write_all(bytes)
        .context("Cannot write downloaded garu binary")?;
    temp.flush()
        .context("Cannot flush downloaded garu binary")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        temp.as_file()
            .set_permissions(fs::Permissions::from_mode(0o755))
            .context("Cannot set executable permissions on updated binary")?;
    }
    temp.as_file()
        .sync_all()
        .context("Cannot sync downloaded garu binary")?;
    temp.persist(exe)
        .map_err(|error| error.error)
        .with_context(|| format!("Cannot replace {}", exe.display()))?;
    Ok(())
}

fn installed_version(exe: &Path) -> Option<String> {
    let output = Command::new(exe).arg("--version").output().ok()?;
    if !output.status.success() {
        return None;
    }
    let version = String::from_utf8(output.stdout).ok()?;
    let trimmed = version.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

pub fn run_update() -> Result<()> {
    let Some(target) = current_target() else {
        bail!("Self-update is only supported on macOS and Linux (ARM64 and x86-64).");
    };
    let exe = executable_path()?;
    let current_bytes = fs::read(&exe).with_context(|| format!("Cannot read {}", exe.display()))?;
    let current_digest = sha256_hex(&current_bytes);

    let origin = std::env::var("GARU_RELEASE_ORIGIN")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| RELEASE_ORIGIN.to_string());
    let origin = origin.trim_end_matches('/');

    let client = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(120))
        .build()
        .context("Cannot initialize HTTP client")?;

    let manifest_url = format!("{origin}/install.sh");
    let script = client
        .get(&manifest_url)
        .send()
        .with_context(|| format!("Cannot fetch release manifest from {manifest_url}"))?
        .error_for_status()
        .with_context(|| format!("Release manifest request failed for {manifest_url}"))?
        .text()
        .context("Cannot read release manifest response")?;

    let expected_digest = parse_digest(&script, target)
        .with_context(|| format!("Release manifest did not contain a valid digest for {target}"))?;

    if current_digest == expected_digest {
        println!("garu {VERSION} is already up to date ({})", exe.display());
        return Ok(());
    }

    let binary_url = format!("{origin}/bin/{expected_digest}/garu-{target}");
    let downloaded = client
        .get(&binary_url)
        .send()
        .with_context(|| format!("Cannot download release binary from {binary_url}"))?
        .error_for_status()
        .with_context(|| format!("Release binary download failed for {binary_url}"))?
        .bytes()
        .context("Cannot read downloaded release binary")?;

    let actual_digest = sha256_hex(&downloaded);
    ensure!(
        actual_digest == expected_digest,
        "Checksum mismatch for garu-{target}: expected {expected_digest}, got {actual_digest}"
    );

    install_binary(&exe, &downloaded)?;

    let Some(new_version) = installed_version(&exe) else {
        if let Err(restore_err) = install_binary(&exe, &current_bytes) {
            bail!(
                "Updated binary failed `--version` check and restoring {} also failed: {restore_err}",
                exe.display()
            );
        }
        bail!(
            "Updated binary failed `--version` check; restored previous binary at {}",
            exe.display()
        );
    };

    if new_version != VERSION {
        println!(
            "Updated garu {VERSION} -> {new_version} ({})",
            exe.display()
        );
    } else {
        println!("Updated garu {new_version} ({})", exe.display());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_matches_known_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn parses_release_digests_and_rejects_invalid_values() {
        let script = r#"
    case "$system/$machine" in
        Darwin/arm64)  target=aarch64-apple-darwin; digest=18d45ca3ad541beec9d328b259e6b2ebe4941492f353ff4da070725000b3586d ;;
        Darwin/x86_64) target=x86_64-apple-darwin; digest=eae19120e58d19a00c11be097f85d3ccef48dd22979c523c237bfb6b128cc63b ;;
        Linux/aarch64|Linux/arm64) target=aarch64-unknown-linux-musl; digest=@aarch64-unknown-linux-musl@ ;;
        Linux/x86_64) target=x86_64-unknown-linux-musl; digest=../../escape ;;
    esac
"#;
        assert_eq!(
            parse_digest(script, "aarch64-apple-darwin").as_deref(),
            Some("18d45ca3ad541beec9d328b259e6b2ebe4941492f353ff4da070725000b3586d")
        );
        assert_eq!(
            parse_digest(script, "x86_64-apple-darwin").as_deref(),
            Some("eae19120e58d19a00c11be097f85d3ccef48dd22979c523c237bfb6b128cc63b")
        );
        assert_eq!(parse_digest(script, "aarch64-unknown-linux-musl"), None);
        assert_eq!(parse_digest(script, "x86_64-unknown-linux-musl"), None);
        assert_eq!(parse_digest(script, "missing-target"), None);
    }
}
