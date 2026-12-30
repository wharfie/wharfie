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
        sync::OnceLock,
    };

    type CF = *const c_void;

    // Linking these frameworks at startup lets CoreFoundation add
    // __CF_USER_TEXT_ENCODING even in a tool launched with a clean environment.
    // Resolve them only on the first wake query, never when constructing Source.
    unsafe extern "C" {
        fn dlopen(path: *const c_char, mode: i32) -> *mut c_void;
        fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
    }

    macro_rules! framework {
        ($api:ident, $path:literal, $($field:ident: $symbol:literal => $ty:ty;)+) => {
            struct $api {
                $($field: $ty,)+
            }

            impl $api {
                fn get() -> Option<&'static Self> {
                    static API: OnceLock<Option<$api>> = OnceLock::new();
                    API.get_or_init(Self::load).as_ref()
                }

                fn load() -> Option<Self> {
                    const RTLD_NOW: i32 = 2;
                    const RTLD_LOCAL: i32 = 4;
                    let path = $path.as_ptr();
                    // SAFETY: absolute, nul-terminated system framework path.
                    // Keep the handle open for the lifetime of the function pointers.
                    let handle = unsafe { dlopen(path, RTLD_NOW | RTLD_LOCAL) };
                    if handle.is_null() {
                        return None;
                    }
                    Some(Self {
                        $($field: {
                            let name = $symbol.as_ptr();
                            // SAFETY: live handle and a nul-terminated symbol name.
                            let ptr = unsafe { dlsym(handle, name) };
                            if ptr.is_null() {
                                return None;
                            }
                            // SAFETY: signatures match IOKitLib.h and CoreFoundation.
                            unsafe { std::mem::transmute::<*mut c_void, $ty>(ptr) }
                        },)+
                    })
                }
            }
        };
    }

    framework! {
        IoKit, c"/System/Library/Frameworks/IOKit.framework/IOKit",
        matching: c"IOServiceMatching" => unsafe extern "C" fn(*const c_char) -> CF;
        service: c"IOServiceGetMatchingService" => unsafe extern "C" fn(u32, CF) -> u32;
        property: c"IORegistryEntryCreateCFProperty" => unsafe extern "C" fn(u32, CF, CF, u32) -> CF;
        release: c"IOObjectRelease" => unsafe extern "C" fn(u32) -> i32;
    }

    framework! {
        Foundation, c"/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation",
        string: c"CFStringCreateWithCString" => unsafe extern "C" fn(CF, *const c_char, u32) -> CF;
        type_id: c"CFGetTypeID" => unsafe extern "C" fn(CF) -> usize;
        number_type: c"CFNumberGetTypeID" => unsafe extern "C" fn() -> usize;
        is_float: c"CFNumberIsFloatType" => unsafe extern "C" fn(CF) -> u8;
        number: c"CFNumberGetValue" => unsafe extern "C" fn(CF, isize, *mut c_void) -> u8;
        release: c"CFRelease" => unsafe extern "C" fn(CF);
    }

    #[test]
    fn system_frameworks_export_the_wake_query_functions() {
        assert!(IoKit::get().is_some());
        assert!(Foundation::get().is_some());
    }

    // Public registry accessors; the root domain property itself isn't
    // guaranteed to be present on every OS release or machine.
    pub(super) fn capabilities() -> Option<u32> {
        let io = IoKit::get()?;
        let cf = Foundation::get()?;
        // SAFETY: nul-terminated static strings, default port/allocator.
        // GetMatchingService consumes the matching dictionary. Release each
        // owned handle after its last use; check CF type before conversion.
        unsafe {
            let matching = (io.matching)(c"IOPMrootDomain".as_ptr());
            if matching.is_null() {
                return None;
            }
            let root = (io.service)(0, matching);
            if root == 0 {
                return None;
            }
            const UTF8: u32 = 0x0800_0100;
            let key = (cf.string)(null(), c"System Capabilities".as_ptr(), UTF8);
            if key.is_null() {
                (io.release)(root);
                return None;
            }
            let value = (io.property)(root, key, null(), 0);
            (cf.release)(key);
            (io.release)(root);
            if value.is_null() {
                return None;
            }
            const SINT64: isize = 4;
            let mut bits = 0i64;
            let valid = (cf.type_id)(value) == (cf.number_type)()
                && (cf.is_float)(value) == 0
                && (cf.number)(value, SINT64, (&raw mut bits).cast()) != 0;
            (cf.release)(value);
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
