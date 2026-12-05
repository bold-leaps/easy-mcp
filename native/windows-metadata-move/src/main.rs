#![allow(non_snake_case)]

use std::{env, ffi::{c_void, OsStr}, os::windows::ffi::OsStrExt, path::Path, process::ExitCode};
use std::io::Read;

type Bool = i32;
type Dword = u32;
type Handle = *mut c_void;
type Pvoid = *mut c_void;

const MOVEFILE_REPLACE_EXISTING: Dword = 0x1;
const MOVEFILE_WRITE_THROUGH: Dword = 0x8;
const FILE_ATTRIBUTE_REPARSE_POINT: Dword = 0x400;
const FILE_ATTRIBUTE_DIRECTORY: Dword = 0x10;
const INVALID_HANDLE_VALUE: Handle = -1_isize as Handle;
const ERROR_ALREADY_EXISTS: Dword = 183;
const GENERIC_READ: Dword = 0x80000000;
const GENERIC_WRITE: Dword = 0x40000000;
const FILE_SHARE_READ: Dword = 1;
const FILE_SHARE_WRITE: Dword = 2;
const FILE_SHARE_DELETE: Dword = 4;
const OPEN_EXISTING: Dword = 3;
const CREATE_NEW: Dword = 1;
const FILE_ATTRIBUTE_NORMAL: Dword = 0x80;
const FILE_FLAG_BACKUP_SEMANTICS: Dword = 0x02000000;
const FILE_FLAG_OPEN_REPARSE_POINT: Dword = 0x00200000;
const FILE_ATTRIBUTE_TAG_INFO_CLASS: Dword = 9;
const READ_CONTROL: Dword = 0x00020000;
const OWNER_SECURITY_INFORMATION: Dword = 0x1;
const DACL_SECURITY_INFORMATION: Dword = 0x4;
const PROTECTED_DACL_SECURITY_INFORMATION: Dword = 0x80000000;
const SECURITY_DESCRIPTOR_REVISION: Dword = 1;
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

#[repr(C)]
struct SecurityAttributes {
    nLength: Dword,
    lpSecurityDescriptor: Pvoid,
    bInheritHandle: Bool,
}

#[repr(C)]
struct FileAttributeTagInfo {
    FileAttributes: Dword,
    ReparseTag: Dword,
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn MoveFileExW(existing: *const u16, new: *const u16, flags: Dword) -> Bool;
    fn GetFileAttributesW(path: *const u16) -> Dword;
    fn GetCurrentProcess() -> Handle;
    fn GetLastError() -> Dword;
    fn CreateDirectoryW(path: *const u16, security: *mut SecurityAttributes) -> Bool;
    fn CreateFileW(
        path: *const u16,
        access: Dword,
        share: Dword,
        security: *mut SecurityAttributes,
        creation: Dword,
        flags: Dword,
        template: Handle,
    ) -> Handle;
    fn GetFileInformationByHandleEx(
        file: Handle,
        information_class: Dword,
        information: Pvoid,
        information_length: Dword,
    ) -> Bool;
    fn WriteFile(
        file: Handle,
        buffer: Pvoid,
        bytes: Dword,
        written: *mut Dword,
        overlapped: Pvoid,
    ) -> Bool;
}

#[link(name = "advapi32")]
unsafe extern "system" {
    fn GetSecurityInfo(
        handle: Handle,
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
    fn InitializeSecurityDescriptor(descriptor: Pvoid, revision: Dword) -> Bool;
    fn SetSecurityDescriptorDacl(
        descriptor: Pvoid,
        present: Bool,
        dacl: Pvoid,
        defaulted: Bool,
    ) -> Bool;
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

fn has_reparse_ancestor(path: &Path) -> bool {
    path.ancestors().any(|ancestor| is_reparse(ancestor) == Some(true))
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
    if has_reparse_ancestor(source) || has_reparse_ancestor(destination)
    {
        return false;
    }
    if !private_acl(source) {
        return false;
    }
    if is_reparse(destination).is_some() && !private_acl(destination) {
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

fn token_user_sid() -> Option<(Handle, Vec<u64>, Pvoid)> {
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
    let mut buffer = vec![0_u64; (size as usize + 7) / 8];
    let read = unsafe {
        GetTokenInformation(
            token,
            TOKEN_USER,
            buffer.as_mut_ptr().cast(),
            (buffer.len() * std::mem::size_of::<u64>()) as Dword,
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

fn acl_is_private(owner: Pvoid, dacl: Pvoid) -> bool {
    if owner.is_null() || dacl.is_null() {
        return false;
    }
    let Some((token, token_buffer, current_sid)) = token_user_sid() else {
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
            if header.AceSize < 8
                || header.AceSize as Dword > acl_size.AclBytesInUse
                || header.AceSize & 3 != 0
            {
                allowed_only_to_owner_or_privileged = false;
                break;
            }
            if header.AceType != ACCESS_ALLOWED_ACE_TYPE
                && header.AceType != ACCESS_DENIED_ACE_TYPE
            {
                allowed_only_to_owner_or_privileged = false;
                break;
            }
            let dacl_start = dacl as usize;
            let ace_start = ace as usize;
            if ace_start < dacl_start + 8
                || ace_start - dacl_start > acl_size.AclBytesInUse as usize
                || ace_start - dacl_start + header.AceSize as usize
                    > acl_size.AclBytesInUse as usize
            {
                allowed_only_to_owner_or_privileged = false;
                break;
            }
            let sid = unsafe { ace.cast::<u8>().add(8).cast::<c_void>() };
            if unsafe { IsValidSid(sid) == 0 } {
                allowed_only_to_owner_or_privileged = false;
                break;
            }
            let sid_length = unsafe { GetLengthSid(sid) };
            if sid_length == 0 || sid_length > (header.AceSize - 8) as Dword {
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
    unsafe { CloseHandle(token) };
    owner_matches && allowed_only_to_owner_or_privileged
}

fn handle_is_not_reparse(handle: Handle) -> bool {
    let mut information = FileAttributeTagInfo {
        FileAttributes: 0,
        ReparseTag: 0,
    };
    unsafe {
        GetFileInformationByHandleEx(
            handle,
            FILE_ATTRIBUTE_TAG_INFO_CLASS,
            (&mut information as *mut FileAttributeTagInfo).cast(),
            std::mem::size_of::<FileAttributeTagInfo>() as Dword,
        ) != 0
            && information.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT == 0
    }
}

fn private_acl(path: &Path) -> bool {
    let attributes = unsafe { GetFileAttributesW(wide(path).as_ptr()) };
    if attributes == u32::MAX || attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return false;
    }
    let handle = unsafe {
        CreateFileW(
            wide(path).as_ptr(),
            READ_CONTROL,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null_mut(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            std::ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return false;
    }
    let private = handle_is_not_reparse(handle) && private_acl_handle(handle);
    unsafe { CloseHandle(handle) };
    private
}

fn private_acl_handle(handle: Handle) -> bool {
    let mut owner = std::ptr::null_mut();
    let mut dacl = std::ptr::null_mut();
    let mut descriptor = std::ptr::null_mut();
    let result = unsafe {
        GetSecurityInfo(
            handle,
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner,
            std::ptr::null_mut(),
            &mut dacl,
            std::ptr::null_mut(),
            &mut descriptor,
        )
    };
    let private = result == 0
        && handle_is_not_reparse(handle)
        && acl_is_private(owner, dacl);
    if !descriptor.is_null() {
        unsafe { LocalFree(descriptor) };
    }
    private
}

fn private_security_attributes() -> Option<(
    Handle,
    Vec<u64>,
    Vec<u32>,
    Vec<u32>,
    SecurityAttributes,
)> {
    let (token, token_buffer, owner) = token_user_sid()?;
    let Some(system) = well_known_sid(WIN_LOCAL_SYSTEM_SID) else {
        unsafe { CloseHandle(token) };
        return None;
    };
    let Some(admins) = well_known_sid(WIN_BUILTIN_ADMINISTRATORS_SID) else {
        unsafe { CloseHandle(token) };
        return None;
    };
    let owner_size = unsafe { GetLengthSid(owner) as usize };
    let system_size = unsafe {
        GetLengthSid(system.as_ptr().cast_mut().cast()) as usize
    };
    let admins_size = unsafe {
        GetLengthSid(admins.as_ptr().cast_mut().cast()) as usize
    };
    if owner_size == 0 || system_size == 0 || admins_size == 0 {
        unsafe { CloseHandle(token) };
        return None;
    }
    let acl_size = 8
        + ((8 + owner_size + 3) & !3)
        + ((8 + system_size + 3) & !3)
        + ((8 + admins_size + 3) & !3);
    let mut acl = vec![0_u32; (acl_size + 3) / 4];
    let initialized = unsafe {
        InitializeAcl(acl.as_mut_ptr().cast(), acl_size as Dword, ACL_REVISION) != 0
    };
    let added = initialized
        && unsafe {
            AddAccessAllowedAce(
                acl.as_mut_ptr().cast(),
                ACL_REVISION,
                GENERIC_ALL,
                owner,
            ) != 0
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
    if !added {
        unsafe { CloseHandle(token) };
        return None;
    }
    let mut descriptor = vec![0_u32; 16];
    let descriptor_ready = unsafe {
        InitializeSecurityDescriptor(
            descriptor.as_mut_ptr().cast(),
            SECURITY_DESCRIPTOR_REVISION,
        ) != 0
            && SetSecurityDescriptorDacl(
                descriptor.as_mut_ptr().cast(),
                1,
                acl.as_mut_ptr().cast(),
                0,
            ) != 0
    };
    if !descriptor_ready {
        unsafe { CloseHandle(token) };
        return None;
    }
    let attributes = SecurityAttributes {
        nLength: std::mem::size_of::<SecurityAttributes>() as Dword,
        lpSecurityDescriptor: descriptor.as_mut_ptr().cast(),
        bInheritHandle: 0,
    };
    Some((token, token_buffer, acl, descriptor, attributes))
}

fn create_private_directory(path: &Path) -> bool {
    if has_reparse_ancestor(path) {
        return false;
    }
    let Some((token, token_buffer, _acl, _descriptor, mut attributes)) =
        private_security_attributes()
    else {
        return false;
    };
    let path_wide = wide(path);
    let created = unsafe { CreateDirectoryW(path_wide.as_ptr(), &mut attributes) } != 0;
    let already_exists = !created && unsafe { GetLastError() } == ERROR_ALREADY_EXISTS;
    let valid = if created || already_exists {
        let handle = unsafe {
            CreateFileW(
                path_wide.as_ptr(),
                GENERIC_READ,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                std::ptr::null_mut(),
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                std::ptr::null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            false
        } else {
            let private = private_acl_handle(handle);
            unsafe { CloseHandle(handle) };
            private
        }
    } else {
        false
    };
    drop(attributes);
    drop(_acl);
    drop(token_buffer);
    unsafe { CloseHandle(token) };
    valid
}

fn write_private_file(path: &Path, contents: &[u8]) -> bool {
    if has_reparse_ancestor(path) {
        return false;
    }
    let Some((token, token_buffer, _acl, _descriptor, mut attributes)) =
        private_security_attributes()
    else {
        return false;
    };
    let path_wide = wide(path);
    let handle = unsafe {
        CreateFileW(
            path_wide.as_ptr(),
            GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            &mut attributes,
            CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT,
            std::ptr::null_mut(),
        )
    };
    let mut valid = handle != INVALID_HANDLE_VALUE;
    if valid {
        valid = private_acl_handle(handle);
    }
    if valid && !contents.is_empty() {
        let mut written = 0;
        valid = contents.len() <= Dword::MAX as usize
            && unsafe {
                WriteFile(
                    handle,
                    contents.as_ptr().cast_mut().cast(),
                    contents.len() as Dword,
                    &mut written,
                    std::ptr::null_mut(),
                ) != 0
            }
            && written as usize == contents.len();
    }
    if handle != INVALID_HANDLE_VALUE {
        unsafe { CloseHandle(handle) };
    }
    drop(attributes);
    drop(_acl);
    drop(token_buffer);
    unsafe { CloseHandle(token) };
    valid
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
    let mut acl = vec![0_u32; (acl_size + 3) / 4];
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
        [flag, directory]
            if flag == OsStr::new("--create-private-dir")
                && create_private_directory(Path::new(directory)) =>
        {
            ExitCode::SUCCESS
        }
        [flag, file] if flag == OsStr::new("--write-private") => {
            let mut contents = Vec::new();
            let read = std::io::stdin()
                .take(1024 * 1024 + 1)
                .read_to_end(&mut contents)
                .is_ok();
            if read && write_private_file(Path::new(file), &contents) {
                ExitCode::SUCCESS
            } else {
                ExitCode::FAILURE
            }
        }
        _ => ExitCode::FAILURE,
    }
}
