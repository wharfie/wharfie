//! Read-only snapshots. Never assert power, request a wake or veto sleep.
use serde::Serialize;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Wake {
    Full,
    Maintenance,
    Unknown,
}

/// IOKit/pwr_mgt/IOPM.h, kIOPMSystemCapabilityCPU and
/// kIOPMSystemCapabilityGraphics. This is system capability, independent
/// of display power, user presence or the reason for the last wake.
fn classify(mask: Option<u32>) -> Wake {
    match mask.map(|bits| bits & 3) {
        Some(3) => Wake::Full,
        Some(1) => Wake::Maintenance,
        _ => Wake::Unknown,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Sleep {
    pub start: u64,
    pub end: u64,
}

/// Each ledger can substitute its own synthetic clock observations in tests.
pub(crate) struct Source {
    pub wake: fn() -> Wake,
    pub last_sleep: fn() -> Option<Sleep>,
}

impl Default for Source {
    fn default() -> Self {
        #[cfg(target_os = "macos")]
        return Self {
            wake: || classify(mac::capabilities()),
            last_sleep: mac::last_sleep,
        };
        #[cfg(not(target_os = "macos"))]
        Self {
            wake: || classify(None),
            last_sleep: || None,
        }
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use super::Sleep;
    use std::{
        ffi::{CStr, c_char, c_void},
        ptr::{null, null_mut},
    };

    type CF = *const c_void;

    #[link(name = "IOKit", kind = "framework")]
    unsafe extern "C" {
        fn IOServiceMatching(name: *const c_char) -> CF;
        fn IOServiceGetMatchingService(port: u32, matching: CF) -> u32;
        fn IORegistryEntryCreateCFProperty(entry: u32, key: CF, allocator: CF, options: u32) -> CF;
        fn IOObjectRelease(object: u32) -> i32;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFStringCreateWithCString(allocator: CF, string: *const c_char, encoding: u32) -> CF;
        fn CFGetTypeID(value: CF) -> usize;
        fn CFNumberGetTypeID() -> usize;
        fn CFNumberIsFloatType(number: CF) -> u8;
        fn CFNumberGetValue(number: CF, kind: isize, output: *mut i64) -> u8;
        fn CFRelease(value: CF);
    }

    // Public registry accessors; the root domain property itself isn't
    // guaranteed to be present on every OS release or machine.
    pub(super) fn capabilities() -> Option<u32> {
        // SAFETY: nul-terminated static strings, default port/allocator.
        // GetMatchingService consumes the matching dictionary. Release each
        // owned handle after its last use; check CF type before conversion.
        unsafe {
            let matching = IOServiceMatching(c"IOPMrootDomain".as_ptr());
            if matching.is_null() {
                return None;
            }
            let root = IOServiceGetMatchingService(0, matching);
            if root == 0 {
                return None;
            }
            const UTF8: u32 = 0x0800_0100;
            let key = CFStringCreateWithCString(null(), c"System Capabilities".as_ptr(), UTF8);
            if key.is_null() {
                IOObjectRelease(root);
                return None;
            }
            let value = IORegistryEntryCreateCFProperty(root, key, null(), 0);
            CFRelease(key);
            IOObjectRelease(root);
            if value.is_null() {
                return None;
            }
            const SINT64: isize = 4;
            let mut bits = 0;
            let valid = CFGetTypeID(value) == CFNumberGetTypeID()
                && CFNumberIsFloatType(value) == 0
                && CFNumberGetValue(value, SINT64, &mut bits) != 0;
            CFRelease(value);
            valid.then(|| u32::try_from(bits).ok()).flatten()
        }
    }

    // Darwin sys/_types/_timeval.h. Read only; a missing or differently
    // sized kernel value isn't evidence of an interval.
    #[repr(C)]
    struct Timeval {
        sec: i64,
        usec: i32,
    }

    unsafe extern "C" {
        fn sysctlbyname(
            name: *const c_char,
            old: *mut Timeval,
            size: *mut usize,
            new: *mut c_void,
            len: usize,
        ) -> i32;
    }

    fn timestamp(name: &CStr) -> Option<u64> {
        let mut value = Timeval { sec: 0, usec: 0 };
        let mut size = size_of::<Timeval>();
        // SAFETY: valid name and writable buffer of the supplied size.
        let result = unsafe { sysctlbyname(name.as_ptr(), &mut value, &mut size, null_mut(), 0) };
        if result != 0
            || size != size_of::<Timeval>()
            || value.sec <= 0
            || !(0..1_000_000).contains(&value.usec)
        {
            return None;
        }
        (value.sec as u64)
            .checked_mul(1000)?
            .checked_add(value.usec as u64 / 1000)
    }

    pub(super) fn last_sleep() -> Option<Sleep> {
        let start = timestamp(c"kern.sleeptime")?;
        let end = timestamp(c"kern.waketime")?;
        // Don't splice times from different cycles.
        (start < end && start == timestamp(c"kern.sleeptime")?).then_some(Sleep { start, end })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requires_known_cpu_and_system_graphics() {
        assert_eq!(classify(Some(15)), Wake::Full);
        assert_eq!(classify(Some(9)), Wake::Maintenance);
        for missing in [None, Some(0), Some(2)] {
            assert_eq!(classify(missing), Wake::Unknown);
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn read_only_power_snapshot() {
        let source = Source::default();
        eprintln!(
            "wake: {:?}, last sleep: {:?}",
            (source.wake)(),
            (source.last_sleep)()
        );
    }
}
