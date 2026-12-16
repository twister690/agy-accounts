param(
  [Parameter(Mandatory=$true, Position=0)]
  [ValidateSet('read', 'write')]
  [string]$Action,
  [Parameter(Mandatory=$false, Position=1)]
  [ValidateSet('legacy', 'unified')]
  [string]$Slot = 'legacy'
)

$ErrorActionPreference = 'Stop'
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = $utf8NoBom
[Console]::OutputEncoding = $utf8NoBom

$cs = @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class WinCredNative {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public uint Flags;
    public uint Type;
    public string TargetName;
    public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist;
    public uint AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredReadW(string target, uint type, uint flags, out IntPtr credPtr);

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredWriteW(ref CREDENTIAL credential, uint flags);

  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern void CredFree(IntPtr cred);

  public static string ReadTarget(string target) {
    IntPtr ptr;
    if (!CredReadW(target, 1u, 0u, out ptr)) {
      int err = Marshal.GetLastWin32Error();
      if (err == 1168) return "{}"; // ERROR_NOT_FOUND
      throw new Exception("CredReadW failed with win32 error " + err);
    }
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));
      if (c.CredentialBlobSize == 0 || c.CredentialBlob == IntPtr.Zero) return "{}";
      byte[] bytes = new byte[c.CredentialBlobSize];
      Marshal.Copy(c.CredentialBlob, bytes, 0, (int)c.CredentialBlobSize);
      // Strip UTF-8 BOM if present
      int offset = (bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF) ? 3 : 0;
      return Encoding.UTF8.GetString(bytes, offset, bytes.Length - offset);
    } finally {
      CredFree(ptr);
    }
  }

  public static void WriteTarget(string target, string userName, string jsonUtf8) {
    byte[] bytes = Encoding.UTF8.GetBytes(jsonUtf8);
    IntPtr blobPtr = Marshal.AllocHGlobal(bytes.Length);
    try {
      Marshal.Copy(bytes, 0, blobPtr, bytes.Length);
      CREDENTIAL cred = new CREDENTIAL();
      cred.Flags = 0u;
      cred.Type = 1u; // CRED_TYPE_GENERIC
      cred.TargetName = target;
      cred.Comment = null;
      cred.CredentialBlobSize = (uint)bytes.Length;
      cred.CredentialBlob = blobPtr;
      cred.Persist = 2u; // CRED_PERSIST_LOCAL_MACHINE
      cred.AttributeCount = 0u;
      cred.Attributes = IntPtr.Zero;
      cred.TargetAlias = null;
      cred.UserName = userName;
      if (!CredWriteW(ref cred, 0u)) {
        int err = Marshal.GetLastWin32Error();
        throw new Exception("CredWriteW failed with win32 error " + err);
      }
    } finally {
      Marshal.FreeHGlobal(blobPtr);
    }
  }
}
'@

Add-Type -TypeDefinition $cs -Language CSharp | Out-Null

if ($Slot -eq 'unified') {
  $targetName = 'gemini:antigravity-unified'
  $userName = 'antigravity-unified'
} else {
  $targetName = 'gemini:antigravity'
  $userName = 'antigravity'
}

if ($Action -eq 'read') {
  $raw = [WinCredNative]::ReadTarget($targetName)
  [Console]::Out.Write($raw)
  exit 0
}

if ($Action -eq 'write') {
  $payload = [Console]::In.ReadToEnd()
  if ([string]::IsNullOrWhiteSpace($payload)) {
    [Console]::Out.Write('{"ok":false,"error":"empty stdin"}')
    exit 1
  }
  try {
    [WinCredNative]::WriteTarget($targetName, $userName, $payload)
    [Console]::Out.Write('{"ok":true}')
    exit 0
  } catch {
    $msg = $_.Exception.Message.Replace('\', '\\').Replace('"', '\"')
    [Console]::Out.Write(('{"ok":false,"error":"' + $msg + '"}'))
    exit 1
  }
}
