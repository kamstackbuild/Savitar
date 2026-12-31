; ═════════════════════════════════════════════════════════════
; Inno Setup Script for Savitar Desktop Video Downloader
; ═════════════════════════════════════════════════════════════

#define MyAppName "Savitar"
#define MyAppVersion "1.1.1"
#define MyAppPublisher "KamStackBuilds"
#define MyAppURL "https://github.com/kamstackbuild"
#define MyAppExeName "Savitar.exe"

[Setup]
; App Details
AppId={{D37F8A4B-96B1-4A6F-B9F2-C5492A72E491}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
AppPublisherURL={#MyAppURL}
AppSupportURL={#MyAppURL}
AppUpdatesURL={#MyAppURL}

; Single-instance lock detection to prevent conflicts during install / uninstall
AppMutex=Savitar_SingleInstance_Mutex_D37F8A4B,Local\Savitar_SingleInstance_Mutex_D37F8A4B

; 64-bit Architecture
ArchitecturesAllowed=x64
ArchitecturesInstallIn64BitMode=x64

; Install location: {autopf}\Savitar (Program Files for admin, Local AppData for standard users)
DefaultDirName={autopf}\{#MyAppName}
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog commandline

; Output Configuration
OutputDir=Output
OutputBaseFilename=Savitar-Setup-v{#MyAppVersion}
SetupIconFile=static\icon.ico
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern

; Uninstaller configuration
UninstallDisplayIcon={app}\icon.ico
UninstallDisplayName={#MyAppName} Desktop Media Downloader by {#MyAppPublisher}

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "Create a &desktop shortcut"; GroupDescription: "Additional shortcuts:"
Name: "runinbackground"; Description: "Run Savitar in the background when Windows starts"; GroupDescription: "Startup options:"

[Files]
; All files inside dist\Savitar folder created by PyInstaller
; Excludes safeguard against accidental developer history, test fixtures, logs, or media files
Source: "dist\Savitar\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs; Excludes: "*downloads_history*,*settings.json*,*history*,*test*,*.log,*.mp4,*.m4a,*.webm,*.part,*.tmp,*.db"

; Icons for shortcut & uninstaller
Source: "static\icon.ico"; DestDir: "{app}"; Flags: ignoreversion
Source: "static\icon.png"; DestDir: "{app}"; Flags: ignoreversion

; Savitar Video Grabber Chrome Extension (clean user-facing folder name)
Source: "extension\*"; DestDir: "{app}\Savitar-Extension"; Flags: ignoreversion recursesubdirs createallsubdirs

; Offline Standalone Redistributables (Embedded for 100% offline installation, deleted after install)
Source: "installer\redist\vc_redist.x64.exe"; DestDir: "{tmp}"; Flags: ignoreversion deleteafterinstall
Source: "installer\redist\MicrosoftEdgeWebView2RuntimeInstallerX64.exe"; DestDir: "{tmp}"; Flags: ignoreversion deleteafterinstall

[Icons]
Name: "{autoprograms}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"; IconFilename: "{app}\icon.ico"
Name: "{autoprograms}\{cm:UninstallProgram,{#MyAppName}}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"; Tasks: desktopicon; IconFilename: "{app}\icon.ico"

[Registry]
; Windows Startup autostart entry gated on runinbackground task
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "Savitar"; ValueData: """{app}\{#MyAppExeName}"" --background"; Tasks: runinbackground; Flags: uninsdeletevalue

; Custom URL Protocol (savitar://) registration
Root: HKCU; Subkey: "Software\Classes\savitar"; ValueType: string; ValueName: ""; ValueData: "URL:Savitar Protocol"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\savitar"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\savitar\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: """{app}\{#MyAppExeName}"",0"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\savitar\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\{#MyAppExeName}"" ""%1"""; Flags: uninsdeletekey

[Run]
; Step 1: Install Visual C++ 2015-2022 (x64) Redistributable silently if not detected (shellexec allows elevation when installer runs with PrivilegesRequired=lowest)
Filename: "{tmp}\vc_redist.x64.exe"; Parameters: "/install /quiet /norestart"; StatusMsg: "Configuring Visual C++ Redistributable (x64)..."; Check: not IsVCRedistInstalled; Flags: runhidden waituntilterminated shellexec

; Step 2: Install Microsoft Edge WebView2 Runtime Evergreen Standalone silently if not detected
Filename: "{tmp}\MicrosoftEdgeWebView2RuntimeInstallerX64.exe"; Parameters: "/silent /install"; StatusMsg: "Configuring Microsoft Edge WebView2 Runtime..."; Check: not IsWebView2Installed; Flags: runhidden waituntilterminated shellexec

; Step 3: Launch Savitar post-install under original (non-elevated) user token to avoid elevated WebView2 conflicts
Filename: "{app}\{#MyAppExeName}"; WorkingDir: "{app}"; Description: "{cm:LaunchProgram,{#StringChange(MyAppName, '&', '&&')}}"; Flags: nowait postinstall skipifsilent runasoriginaluser

[InstallDelete]
; An upgrade must not run on libraries left over from the previous version
Type: filesandordirs; Name: "{app}\_internal"

[UninstallDelete]
; Complete application cleanup: preserve user settings/history/cookies/bin unless confirmed in CurUninstallStepChanged
Type: filesandordirs; Name: "{userappdata}\Savitar"; Check: ShouldDeleteUserData
Type: filesandordirs; Name: "{localappdata}\Savitar"; Check: ShouldDeleteUserData
; Only Savitar's own folders: the user may have chosen a folder that holds other files
Type: filesandordirs; Name: "{app}\_internal"
Type: filesandordirs; Name: "{app}\bin"
Type: filesandordirs; Name: "{app}\Savitar-Extension"
Type: dirifempty; Name: "{app}"

[Code]
// ─────────────────────────────────────────────────────────────
// VC++ Redistributable 2015-2022 (x64) Detection
// ─────────────────────────────────────────────────────────────
function IsVCRedistInstalled: Boolean;
var
  InstalledVal: Cardinal;
begin
  Result := False;

  // Check 64-bit Registry
  if RegQueryDWordValue(HKLM64, 'SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64', 'Installed', InstalledVal) or
     RegQueryDWordValue(HKLM64, 'SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\X64', 'Installed', InstalledVal) then
  begin
    if InstalledVal = 1 then
    begin
      Result := True;
      Exit;
    end;
  end;

  // Check WOW6432Node / 32-bit Registry
  if RegQueryDWordValue(HKLM, 'SOFTWARE\WOW6432Node\Microsoft\VisualStudio\14.0\VC\Runtimes\x64', 'Installed', InstalledVal) or
     RegQueryDWordValue(HKLM, 'SOFTWARE\WOW6432Node\Microsoft\VisualStudio\14.0\VC\Runtimes\X64', 'Installed', InstalledVal) or
     RegQueryDWordValue(HKLM, 'SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64', 'Installed', InstalledVal) or
     RegQueryDWordValue(HKLM, 'SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\X64', 'Installed', InstalledVal) then
  begin
    if InstalledVal = 1 then
    begin
      Result := True;
      Exit;
    end;
  end;
end;

// ─────────────────────────────────────────────────────────────
// Microsoft Edge WebView2 Runtime Detection
// ─────────────────────────────────────────────────────────────
function HasWebView2BinaryInBase(const BaseDir: String): Boolean;
var
  FindRec: TFindRec;
begin
  Result := False;
  if (BaseDir = '') or (not DirExists(BaseDir)) then
    Exit;

  if FileExists(BaseDir + '\msedgewebview2.exe') then
  begin
    Result := True;
    Exit;
  end;

  if FindFirst(BaseDir + '\*', FindRec) then
  begin
    try
      repeat
        if ((FindRec.Attributes and FILE_ATTRIBUTE_DIRECTORY) <> 0) and
           (FindRec.Name <> '.') and (FindRec.Name <> '..') then
        begin
          if FileExists(BaseDir + '\' + FindRec.Name + '\msedgewebview2.exe') then
          begin
            Result := True;
            Exit;
          end;
        end;
      until not FindNext(FindRec);
    finally
      FindClose(FindRec);
    end;
  end;
end;

function HasWebView2BinaryAtRegValue(const RootKey: Integer; const SubKey, ValueName: String): Boolean;
var
  Loc: String;
begin
  Result := False;
  if RegQueryStringValue(RootKey, SubKey, ValueName, Loc) then
  begin
    if HasWebView2BinaryInBase(Loc) then
      Result := True;
  end;
end;

function IsWebView2Installed: Boolean;
begin
  Result := False;

  // 1. Filesystem check (must contain an actual msedgewebview2.exe binary, never trust an empty folder)
  if HasWebView2BinaryInBase(ExpandConstant('{commonpf32}\Microsoft\EdgeWebView\Application')) or
     HasWebView2BinaryInBase(ExpandConstant('{commonpf}\Microsoft\EdgeWebView\Application')) or
     HasWebView2BinaryInBase(ExpandConstant('{localappdata}\Microsoft\EdgeWebView\Application')) then
  begin
    Result := True;
    Exit;
  end;

  // 2. Custom InstallLocation / Location fallback — still requires msedgewebview2.exe on disk
  // (Never skip installing WebView2 solely due to stale EdgeUpdate pv or empty Uninstall keys.)
  if HasWebView2BinaryAtRegValue(HKLM64, 'SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Microsoft Edge WebView2 Runtime', 'InstallLocation') or
     HasWebView2BinaryAtRegValue(HKLM, 'SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Microsoft Edge WebView2 Runtime', 'InstallLocation') or
     HasWebView2BinaryAtRegValue(HKLM, 'SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\Microsoft Edge WebView2 Runtime', 'InstallLocation') or
     HasWebView2BinaryAtRegValue(HKCU, 'SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Microsoft Edge WebView2 Runtime', 'InstallLocation') or
     HasWebView2BinaryAtRegValue(HKLM64, 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'Location') or
     HasWebView2BinaryAtRegValue(HKLM, 'SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'Location') or
     HasWebView2BinaryAtRegValue(HKCU, 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'Location') then
  begin
    Result := True;
    Exit;
  end;
end;

// ─────────────────────────────────────────────────────────────
// User Confirmation for Settings / History Deletion on Uninstall
// ─────────────────────────────────────────────────────────────
var
  AskedDeleteUserData: Boolean;
  ConfirmedDeleteUserData: Boolean;

function ShouldDeleteUserData(): Boolean;
begin
  // In [UninstallDelete], Check functions are evaluated by Setup when preparing the uninstall log.
  // We return False here so Inno Setup does not unconditionally wipe user data during uninstallation.
  // Note: Calling UninstallSilent() inside a Check function causes a fatal runtime crash during Setup.
  // The actual user confirmation dialog and deletion is handled cleanly in CurUninstallStepChanged during uninstall.
  Result := False;
end;

function ConfirmDeleteUserDataOnUninstall(): Boolean;
begin
  if not AskedDeleteUserData then
  begin
    AskedDeleteUserData := True;
    if UninstallSilent() then
      ConfirmedDeleteUserData := False
    else
      ConfirmedDeleteUserData := (MsgBox('Do you want to delete your Savitar settings and download history?',
                                  mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES);
  end;
  Result := ConfirmedDeleteUserData;
end;

// ─────────────────────────────────────────────────────────────
// Single-Instance Running App Detection on Setup Launch
// ─────────────────────────────────────────────────────────────
function InitializeSetup(): Boolean;
begin
  Result := True;
  while CheckForMutexes('Savitar_SingleInstance_Mutex_D37F8A4B,Local\Savitar_SingleInstance_Mutex_D37F8A4B') do
  begin
    if WizardSilent() then
    begin
      Result := False;
      Exit;
    end;
    if MsgBox('Savitar is currently running.' + #13#10 + #13#10 +
              'Please close Savitar before continuing with the installation.',
              mbConfirmation, MB_OKCANCEL) = IDCANCEL then
    begin
      Result := False;
      Exit;
    end;
  end;
end;

// ─────────────────────────────────────────────────────────────
// Single-Instance Running App Detection on Uninstall Launch
// ─────────────────────────────────────────────────────────────
function InitializeUninstall(): Boolean;
begin
  Result := True;
  while CheckForMutexes('Savitar_SingleInstance_Mutex_D37F8A4B,Local\Savitar_SingleInstance_Mutex_D37F8A4B') do
  begin
    if UninstallSilent() then
    begin
      Result := False;
      Exit;
    end;
    if MsgBox('Savitar is currently running.' + #13#10 + #13#10 +
              'Please close Savitar before uninstalling.',
              mbConfirmation, MB_OKCANCEL) = IDCANCEL then
    begin
      Result := False;
      Exit;
    end;
  end;
end;

// ─────────────────────────────────────────────────────────────
// Full Clean Wash on Uninstall (Preserving Personal Downloads)
// ─────────────────────────────────────────────────────────────
procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  AppDataFolder, LocalAppDataFolder: String;
begin
  if CurUninstallStep = usPostUninstall then
  begin
    AppDataFolder := ExpandConstant('{userappdata}\Savitar');
    LocalAppDataFolder := ExpandConstant('{localappdata}\Savitar');

    // Cleanly wash user data (settings, history, cookies, downloaded tools) only if confirmed (never touches personal Downloads)
    if ConfirmDeleteUserDataOnUninstall() then
    begin
      if DirExists(AppDataFolder) then
        DelTree(AppDataFolder, True, True, True);
      if DirExists(LocalAppDataFolder) then
        DelTree(LocalAppDataFolder, True, True, True);
    end
    else
    begin
      // Even when preserving user data, clean disposable WebView2 cache directory
      if DirExists(LocalAppDataFolder + '\EBWebView') then
        DelTree(LocalAppDataFolder + '\EBWebView', True, True, True);
    end;

    // Clean up autostart Run registry key if registered
    RegDeleteValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Run', 'Savitar');
  end;
end;
