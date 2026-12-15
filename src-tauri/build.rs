use std::env;
use std::path::{Path, PathBuf};
use std::process::Command;

/// Compiles a Swift helper (`helper/<name>.swift`) into `binaries/<name>-<target>`
/// so it can be bundled as a Tauri sidecar.
fn build_swift_binary(name: &str) {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let target = env::var("TARGET").unwrap_or_else(|_| "aarch64-apple-darwin".into());
    if !target.contains("apple-darwin") {
        println!("cargo:warning={name} helper is only built for macOS targets");
        return;
    }

    let source = manifest_dir.join(format!("helper/{name}.swift"));
    let binaries = manifest_dir.join("binaries");
    let output = binaries.join(format!("{name}-{target}"));
    println!("cargo:rerun-if-changed={}", source.display());

    std::fs::create_dir_all(&binaries).expect("create binaries directory");

    if !needs_rebuild(&source, &output) {
        ensure_executable(&output);
        return;
    }

    let arch = if target.starts_with("aarch64") {
        "arm64"
    } else {
        "x86_64"
    };
    let deployment_target = format!("{arch}-apple-macos14.0");
    let module_cache = manifest_dir.join("target").join("swift-module-cache");
    std::fs::create_dir_all(&module_cache).expect("create swift module cache");

    let result = Command::new("xcrun")
        .args([
            "swiftc",
            "-swift-version",
            "5",
            "-O",
            "-target",
            &deployment_target,
            "-module-cache-path",
        ])
        .arg(&module_cache)
        .arg(&source)
        .arg("-o")
        .arg(&output)
        .output();

    match result {
        Ok(out) if out.status.success() => {
            ensure_executable(&output);
            println!("cargo:warning=built {name} helper");
        }
        Ok(out) => {
            let stderr = String::from_utf8_lossy(&out.stderr);
            panic!(
                "failed to compile the {name} helper with xcrun swiftc.\n\
                 Install Xcode Command Line Tools (`xcode-select --install`) and retry.\n{stderr}"
            );
        }
        Err(error) => {
            panic!(
                "could not run `xcrun swiftc` to build the {name} helper: {error}.\n\
                 Install Xcode Command Line Tools (`xcode-select --install`) and retry."
            );
        }
    }
}

fn needs_rebuild(source: &Path, output: &Path) -> bool {
    let Ok(output_meta) = std::fs::metadata(output) else {
        return true;
    };
    let Ok(source_meta) = std::fs::metadata(source) else {
        return true;
    };
    match (source_meta.modified(), output_meta.modified()) {
        (Ok(src), Ok(out)) => src > out,
        _ => true,
    }
}

fn ensure_executable(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = std::fs::metadata(path) {
            let mut perms = meta.permissions();
            perms.set_mode(0o755);
            let _ = std::fs::set_permissions(path, perms);
        }
    }
}

fn main() {
    build_swift_binary("sc_recorder");
    build_swift_binary("input_lock");
    tauri_build::build();
}
