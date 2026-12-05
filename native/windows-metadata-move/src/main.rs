#![allow(non_snake_case)]

use std::{env, ffi::{c_void, OsStr}, os::windows::ffi::OsStrExt, path::Path, process::ExitCode};

type Bool = i32;
type Dword = u32;
type Handle = *mut c_void;
type Pvoid = *mut c_void;

const MOVEFILE_REPLACE_EXISTING: Dword = 0x1;
const MOVEFILE_WRITE_THROUGH: Dword = 0x8;
const FILE_ATTRIBUTE_REPARSE_POINT: Dword = 0x400;
const FILE_ATTRIBUTE_DIRECTORY: Dword = 0x10;
const OWNER_SECURITY_INFORMATION: Dword = 0x1;
const DACL_SECURITY_INFORMATION: Dword = 0x4;
const PROTECTED_DACL_SECURITY_INFORMATION: Dword = 0x80000000;
const SE_FILE_OBJECT: Dword = 1;
const TOKEN_USER: Dword = 1;
const ACL_SIZE_INFORMATION_CLASS: Dword = 2;
const ACL_REVISION: Dword = 2;
const GENERIC_ALL: Dword = 0x10000000;
const ACCESS_ALLOWED_ACE_TYPE: u8 = 0;
const ACCESS_DENIED_ACE_TYPE: u8 = 1;
const WIN_LOCAL_SYSTEM_SID: Dword = 22;
const WIN_BUILTIN_ADMINISTRATORS_SID: Dword = 26;

#[repr(C)]
struct SidAndAttributes {
    Sid: Pvoid,
    Attributes: Dword,
}

#[repr(C)]
struct TokenUser {
    User: SidAndAttributes,
}

#[repr(C)]
struct AclSizeInformation {
    AceCount: Dword,
    AclBytesInUse: Dword,
    AclBytesFree: Dword,
}

#[repr(C)]
struct AceHeader {
    AceType: u8,
    AceFlags: u8,
    AceSize: u16,
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn MoveFileExW(existing: *const u16, new: *const u16, flags: Dword) -> Bool;
    fn GetFileAttributesW(path: *const u16) -> Dword;
    fn GetCurrentProcess() -> Handle;
}

#[link(name = "advapi32")]
unsafe extern "system" {
    fn GetNamedSecurityInfoW(
        object_name: *const u16,
        object_type: Dword,
        security_info: Dword,
        owner: *mut Pvoid,
        group: *mut Pvoid,
        dacl: *mut Pvoid,
        sacl: *mut Pvoid,
        security_descriptor: *mut Pvoid,
    ) -> Dword;
    fn GetAce(acl: Pvoid, index: Dword, ace: *mut Pvoid) -> Bool;
    fn GetAclInformation(
        acl: Pvoid,
        information: *mut AclSizeInformation,
        information_length: Dword,
        information_class: Dword,
    ) -> Bool;
    fn EqualSid(first: Pvoid, second: Pvoid) -> Bool;
    fn IsValidSid(sid: Pvoid) -> Bool;
    fn IsWellKnownSid(sid: Pvoid, sid_type: Dword) -> Bool;
    fn InitializeAcl(acl: Pvoid, length: Dword, revision: Dword) -> Bool;
    fn AddAccessAllowedAce(acl: Pvoid, revision: Dword, access_mask: Dword, sid: Pvoid) -> Bool;
    fn GetLengthSid(sid: Pvoid) -> Dword;
    fn CreateWellKnownSid(
        sid_type: Dword,
        domain_sid: Pvoid,
        sid: Pvoid,
        sid_size: *mut Dword,
    ) -> Bool;
    fn SetNamedSecurityInfoW(
        object_name: *const u16,
        object_type: Dword,
        security_info: Dword,
        owner: Pvoid,
        group: Pvoid,
        dacl: Pvoid,
        sacl: Pvoid,
    ) -> Dword;
    fn OpenProcessToken(process: Handle, access: Dword, token: *mut Handle) -> Bool;
    fn GetTokenInformation(
        token: Handle,
        information_class: Dword,
        information: Pvoid,
        information_length: Dword,
        return_length: *mut Dword,
    ) -> Bool;
    fn CloseHandle(handle: Handle) -> Bool;
    fn LocalFree(memory: Pvoid) -> Pvoid;
}

fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain([0]).collect()
}

fn absolute_same_parent(source: &Path, destination: &Path) -> bool {
    source.is_absolute()
        && destination.is_absolute()
        && source != destination
        && source.parent() == destination.parent()
}

fn is_reparse(path: &Path) -> Option<bool> {
    let attributes = unsafe { GetFileAttributesW(wide(path).as_ptr()) };
    if attributes == u32::MAX {
        return None;
    }
    Some(attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0)
}

fn move_metadata(source: &Path, destination: &Path) -> bool {
    if !absolute_same_parent(source, destination) {
        return false;
    }
    let source_attributes = unsafe { GetFileAttributesW(wide(source).as_ptr()) };
    if source_attributes == u32::MAX
        || source_attributes & FILE_ATTRIBUTE_DIRECTORY != 0
        || source_attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
    {
        return false;
    }
    if is_reparse(destination) == Some(true)
        || is_reparse(source.parent().unwrap_or(source)) == Some(true)
    {
        return false;
    }
    let source_wide = wide(source);
    let destination_wide = wide(destination);
    unsafe {
        MoveFileExW(
            source_wide.as_ptr(),
            destination_wide.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        ) != 0
    }
}

fn token_user_sid() -> Option<(Handle, Vec<u8>, Pvoid)> {
    let mut token = std::ptr::null_mut();
    let opened = unsafe { OpenProcessToken(GetCurrentProcess(), 0x0008, &mut token) };
    if opened == 0 {
        return None;
    }
    let mut size = 0;
    unsafe {
        GetTokenInformation(token, TOKEN_USER, std::ptr::null_mut(), 0, &mut size);
    }
    if size == 0 {
        unsafe { CloseHandle(token) };
        return None;
    }
    let mut buffer = vec![0_u8; size as usize];
    let read = unsafe {
        GetTokenInformation(
            token,
            TOKEN_USER,
            buffer.as_mut_ptr().cast(),
            size,
            &mut size,
        )
    };
    if read == 0 {
        unsafe { CloseHandle(token) };
        return None;
    }
    let user = unsafe { &*buffer.as_ptr().cast::<TokenUser>() };
    Some((token, buffer, user.User.Sid))
}

fn private_acl(path: &Path) -> bool {
    let attributes = unsafe { GetFileAttributesW(wide(path).as_ptr()) };
    if attributes == u32::MAX || attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return false;
    }

    let mut owner = std::ptr::null_mut();
    let mut dacl = std::ptr::null_mut();
    let mut descriptor = std::ptr::null_mut();
    let result = unsafe {
        GetNamedSecurityInfoW(
            wide(path).as_ptr(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner,
            std::ptr::null_mut(),
            &mut dacl,
            std::ptr::null_mut(),
            &mut descriptor,
        )
    };
    if result != 0 || owner.is_null() || dacl.is_null() {
        if !descriptor.is_null() {
            unsafe { LocalFree(descriptor) };
        }
        return false;
    }

    let Some((token, token_buffer, current_sid)) = token_user_sid() else {
        unsafe { LocalFree(descriptor) };
        return false;
    };
    let owner_matches = unsafe { EqualSid(owner, current_sid) != 0 };
    let mut acl_size = AclSizeInformation { AceCount: 0, AclBytesInUse: 0, AclBytesFree: 0 };
    let acl_valid = unsafe {
        GetAclInformation(
            dacl,
            &mut acl_size,
            std::mem::size_of::<AclSizeInformation>() as Dword,
            ACL_SIZE_INFORMATION_CLASS,
        ) != 0
    };
    let mut allowed_only_to_owner_or_privileged = acl_valid;
    if acl_valid {
        for index in 0..acl_size.AceCount {
            let mut ace = std::ptr::null_mut();
            if unsafe { GetAce(dacl, index, &mut ace) == 0 } || ace.is_null() {
                allowed_only_to_owner_or_privileged = false;
                break;
            }
            let header = unsafe { &*ace.cast::<AceHeader>() };
            if header.AceSize < 8 {
                allowed_only_to_owner_or_privileged = false;
                break;
            }
            if header.AceType != ACCESS_ALLOWED_ACE_TYPE
                && header.AceType != ACCESS_DENIED_ACE_TYPE
            {
                allowed_only_to_owner_or_privileged = false;
                break;
            }
            let sid = unsafe { ace.cast::<u8>().add(8).cast::<c_void>() };
            if unsafe { IsValidSid(sid) == 0 } {
                allowed_only_to_owner_or_privileged = false;
                break;
            }
            if header.AceType == ACCESS_ALLOWED_ACE_TYPE {
                let trusted = unsafe {
                    EqualSid(sid, owner) != 0
                        || IsWellKnownSid(sid, WIN_LOCAL_SYSTEM_SID) != 0
                        || IsWellKnownSid(sid, WIN_BUILTIN_ADMINISTRATORS_SID) != 0
                };
                if !trusted {
                    allowed_only_to_owner_or_privileged = false;
                    break;
                }
            }
        }
    }
    drop(token_buffer);
    unsafe {
        CloseHandle(token);
        LocalFree(descriptor);
    }
    owner_matches && allowed_only_to_owner_or_privileged
}

fn well_known_sid(sid_type: Dword) -> Option<Vec<u8>> {
    let mut size = 0;
    unsafe {
        CreateWellKnownSid(
            sid_type,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut size,
        );
    }
    if size == 0 {
        return None;
    }
    let mut sid = vec![0_u8; size as usize];
    let created = unsafe {
        CreateWellKnownSid(
            sid_type,
            std::ptr::null_mut(),
            sid.as_mut_ptr().cast(),
            &mut size,
        )
    };
    (created != 0).then_some(sid)
}

fn protect_private(path: &Path) -> bool {
    let attributes = unsafe { GetFileAttributesW(wide(path).as_ptr()) };
    if attributes == u32::MAX || attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return false;
    }
    let Some((token, token_buffer, owner)) = token_user_sid() else {
        return false;
    };
    let Some(system) = well_known_sid(WIN_LOCAL_SYSTEM_SID) else {
        unsafe { CloseHandle(token) };
        return false;
    };
    let Some(admins) = well_known_sid(WIN_BUILTIN_ADMINISTRATORS_SID) else {
        unsafe { CloseHandle(token) };
        return false;
    };
    let owner_size = unsafe { GetLengthSid(owner) as usize };
    let system_size = unsafe { GetLengthSid(system.as_ptr().cast_mut().cast()) as usize };
    let admins_size = unsafe { GetLengthSid(admins.as_ptr().cast_mut().cast()) as usize };
    let acl_size = 8
        + ((8 + owner_size + 3) & !3)
        + ((8 + system_size + 3) & !3)
        + ((8 + admins_size + 3) & !3);
    let mut acl = vec![0_u8; acl_size];
    let initialized = unsafe {
        InitializeAcl(acl.as_mut_ptr().cast(), acl_size as Dword, ACL_REVISION) != 0
    };
    let added = initialized
        && unsafe {
            AddAccessAllowedAce(acl.as_mut_ptr().cast(), ACL_REVISION, GENERIC_ALL, owner) != 0
        }
        && unsafe {
            AddAccessAllowedAce(
                acl.as_mut_ptr().cast(),
                ACL_REVISION,
                GENERIC_ALL,
                system.as_ptr().cast_mut().cast(),
            ) != 0
        }
        && unsafe {
            AddAccessAllowedAce(
                acl.as_mut_ptr().cast(),
                ACL_REVISION,
                GENERIC_ALL,
                admins.as_ptr().cast_mut().cast(),
            ) != 0
        };
    let applied = added
        && unsafe {
            SetNamedSecurityInfoW(
                wide(path).as_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                acl.as_mut_ptr().cast(),
                std::ptr::null_mut(),
            ) == 0
        };
    if !applied {
        eprintln!("acl protection failed: {}", std::io::Error::last_os_error());
    }
    drop(token_buffer);
    unsafe { CloseHandle(token) };
    applied
}

fn main() -> ExitCode {
    let arguments: Vec<_> = env::args_os().skip(1).collect();
    match arguments.as_slice() {
        [source, destination]
            if move_metadata(Path::new(source), Path::new(destination)) =>
        {
            ExitCode::SUCCESS
        }
        [flag, file] if flag == OsStr::new("--check-private") && private_acl(Path::new(file)) => {
            ExitCode::SUCCESS
        }
        [flag, file]
            if flag == OsStr::new("--protect-private") && protect_private(Path::new(file)) =>
        {
            ExitCode::SUCCESS
        }
        _ => ExitCode::FAILURE,
    }
}
