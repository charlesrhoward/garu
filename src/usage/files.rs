use anyhow::Result;
use std::{
    collections::HashSet,
    fs,
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
};

pub struct LogFiles {
    pub files: Vec<PathBuf>,
    pub warnings: Vec<String>,
    pub readable: bool,
}

pub fn split_configured_paths(value: Option<String>) -> Vec<PathBuf> {
    value
        .into_iter()
        .flat_map(|paths| {
            std::env::split_paths(&paths)
                .map(|p| PathBuf::from(p.to_string_lossy().trim()))
                .filter(|p| !p.as_os_str().is_empty())
                .collect::<Vec<_>>()
        })
        .collect()
}

pub fn unique_paths(paths: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut seen = HashSet::new();
    paths
        .into_iter()
        .filter(|path| seen.insert(path.canonicalize().unwrap_or_else(|_| path.clone())))
        .collect()
}

pub fn find_logs(root: &Path) -> LogFiles {
    let mut result = LogFiles {
        files: vec![],
        warnings: vec![],
        readable: false,
    };
    let mut visited = HashSet::new();
    let mut directories = vec![root.to_owned()];
    while let Some(dir) = directories.pop() {
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(error) => {
                if dir != root || error.kind() != std::io::ErrorKind::NotFound {
                    result
                        .warnings
                        .push(format!("Cannot read {}: {error}", dir.display()));
                }
                continue;
            }
        };
        result.readable = true;
        for entry in entries {
            let target = entry.and_then(|e| Ok((e.file_name(), e.path().canonicalize()?)));
            match target {
                Ok((_, path)) if path.is_dir() => {
                    if visited.insert(path.clone()) {
                        directories.push(path);
                    }
                }
                Ok((name, path))
                    if name.to_string_lossy().ends_with(".jsonl") && path.is_file() =>
                {
                    if visited.insert(path.clone()) {
                        result.files.push(path);
                    }
                }
                Ok(_) => (),
                Err(error) => result.warnings.push(format!(
                    "Cannot inspect entry in {}: {error}",
                    dir.display()
                )),
            }
        }
    }
    result
}

pub fn read_lines(path: &Path, mut on_line: impl FnMut(&str)) -> Result<usize> {
    let mut reader = BufReader::new(fs::File::open(path)?);
    let mut buf = vec![];
    let mut skipped = 0;
    loop {
        buf.clear();
        if reader.read_until(b'\n', &mut buf)? == 0 {
            break;
        }
        match std::str::from_utf8(&buf) {
            Ok(line) => on_line(line),
            Err(_) => skipped += 1,
        }
    }
    Ok(skipped)
}
