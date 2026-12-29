// Compiled next to each revision's unmodified src/si/credentials.rs by
// test_linux_credential_migration.py. Vault::default() selects Native.
mod credentials;

use credentials::{account, Vault};
use std::env;

const ENDPOINT: &str = "https://credential-migration.invalid/v1/chat/completions";
const ORIGINAL: &str = "synthetic-before-upgrade";
const REPLACEMENT: &str = "synthetic-after-upgrade";

fn main() -> Result<(), String> {
    let home = env::current_dir().expect("missing disposable home");
    assert_eq!(env::var_os("HOME").as_deref(), Some(home.as_os_str()));
    let address = format!("unix:path={}/bus", home.display());
    if env::var("DBUS_SESSION_BUS_ADDRESS").as_deref() != Ok(address.as_str()) {
        return Err("private bus required".into());
    }

    let profile = home.join("profile");
    let id = account(&profile, ENDPOINT)?;
    let vault = Vault::default().0;
    // Never print the returned value, even when the comparison fails.
    let check = |expected: Option<&str>| -> Result<(), String> {
        if vault.get(&id)?.as_deref() != expected {
            return Err("unexpected credential value or presence".into());
        }
        Ok(())
    };
    match env::args().nth(1).as_deref() {
        Some("seed") => {
            check(None)?;
            vault.set(&id, ORIGINAL)?;
            check(Some(ORIGINAL))
        }
        Some("upgrade") => {
            check(Some(ORIGINAL))?;
            let other = account(&profile, "https://other.invalid/v1/chat/completions")?;
            if vault.get(&other)?.is_some() || vault.get(&account(&home, ENDPOINT)?)?.is_some() {
                return Err("credential escaped its endpoint or profile".into());
            }
            vault.set(&id, REPLACEMENT)?;
            check(Some(REPLACEMENT))
        }
        Some("replaced") => check(Some(REPLACEMENT)),
        Some("delete") => {
            check(Some(REPLACEMENT))?;
            vault.delete(&id)?;
            check(None)?;
            vault.delete(&id)
        }
        Some("absent") => check(None),
        Some("cleanup") => vault.delete(&id),
        _ => Err("unknown migration phase".into()),
    }
}
