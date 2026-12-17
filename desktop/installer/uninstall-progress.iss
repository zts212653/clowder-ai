var
  UninstallProcessStartedAt: Cardinal;
  UninstallFormCreatedAt: Cardinal;
  UninstallProgressLast: Integer;

function UninstallTickCount: Cardinal;
  external 'GetTickCount@kernel32.dll stdcall';

function FormatUninstallMessage(const Key, A1, A2, A3: String): String;
var
  S: String;
begin
  S := CustomMessage(Key);
  if A1 <> '' then StringChangeEx(S, '%1', A1, True);
  if A2 <> '' then StringChangeEx(S, '%2', A2, True);
  if A3 <> '' then StringChangeEx(S, '%3', A3, True);
  Result := S;
end;

procedure SetUninstallProgress(const Position: Integer; const Caption: String);
begin
  if Position > UninstallProgressLast then UninstallProgressLast := Position;
  if UninstallProgressLast > 100 then UninstallProgressLast := 100;
  if UninstallProgressForm = nil then exit;
  UninstallProgressForm.ProgressBar.Max := 100;
  UninstallProgressForm.ProgressBar.Position := UninstallProgressLast;
  if Caption <> '' then UninstallProgressForm.StatusLabel.Caption := Caption;
  UninstallProgressForm.Update;
end;

procedure SetUninstallStage(const Key, A1, A2, A3: String; const Position: Integer);
var
  Caption: String;
begin
  Caption := FormatUninstallMessage(Key, A1, A2, A3);
  SetUninstallProgress(Position, Caption);
  Log('Uninstall stage ' + Key + ': progress=' + IntToStr(UninstallProgressLast) + ', caption=' + Caption);
end;

function InitializeUninstall(): Boolean;
begin
  Result := True;
  UninstallProcessStartedAt := UninstallTickCount;
  Log('Uninstall process: started');
end;

procedure InitializeUninstallProgressForm();
begin
  UninstallFormCreatedAt := UninstallTickCount;
  UninstallProgressLast := 2;
  if UninstallProgressForm <> nil then begin
    UninstallProgressForm.ProgressBar.Max := 100;
    UninstallProgressForm.ProgressBar.Position := UninstallProgressLast;
    UninstallProgressForm.StatusLabel.WordWrap := True;
    UninstallProgressForm.StatusLabel.Caption := CustomMessage('UninstallPreparing');
    UninstallProgressForm.Update;
  end;
  Log('Uninstall stage form-initialized: elapsedMs=' +
    IntToStr(UninstallFormCreatedAt - UninstallProcessStartedAt));
end;

procedure UninstallToolOutput(const S: String; const Error, FirstLine: Boolean);
begin
  Log('Uninstall tool: ' + S);
end;

function RunUninstallStop(const AppDir: String): Boolean;
var
  PowerShellPath, Params: String;
  ExitCode: Integer;
  Started: Cardinal;
begin
  PowerShellPath := ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe');
  Params := '-NoProfile -ExecutionPolicy Bypass -File "' + AppDir +
    '\scripts\stop-installed-desktop.ps1" -AppDir "' + AppDir + '"';
  Started := UninstallTickCount;
  ExitCode := -1;
  try
    Result := ExecAndLogOutput(PowerShellPath, Params, AppDir, SW_HIDE,
      ewWaitUntilTerminated, ExitCode, @UninstallToolOutput);
  except
    Result := False;
    Log('Uninstall stop-script exception: ' + GetExceptionMessage);
  end;
  Log('Uninstall stage stop-script: elapsedMs=' +
    IntToStr(UninstallTickCount - Started) + ', exit=' + IntToStr(ExitCode));
  if (not Result) or (ExitCode <> 0) then begin
    Log('Uninstall stage stop-script: failed; cleanup will still be attempted');
    Result := False;
  end;
end;

function RemoveScriptsJunction(const AppDir: String): Boolean;
var
  LinkPath: String;
  Started: Cardinal;
begin
  Result := True;
  LinkPath := AppDir + '\scripts\node_modules';
  if not DirExists(LinkPath) then exit;
  Started := UninstallTickCount;
  if RemoveDir(LinkPath) then
    Log('Uninstall stage junction-unlink: elapsedMs=' + IntToStr(UninstallTickCount - Started))
  else begin
    Log('Uninstall stage junction-unlink: RemoveDir failed; cleanup helper will unlink safely');
    Result := False;
  end;
end;

procedure UninstallCleanupOutput(const S: String; const Error, FirstLine: Boolean);
var
  Fields: TArrayOfString;
  Percent: Integer;
  Caption: String;
begin
  Log('Uninstall cleanup: ' + S);
  if Error then exit;
  Fields := StringSplit(S, ['|'], stAll);
  if GetArrayLength(Fields) < 2 then exit;
  if Fields[0] = 'PROGRESS' then begin
    if GetArrayLength(Fields) >= 5 then begin
      Percent := StrToIntDef(Fields[1], 0);
      if Percent < 0 then Percent := 0;
      if Percent > 100 then Percent := 100;
      if Fields[2] = 'finish' then
        SetUninstallProgress(8 + (Percent * 82) div 100, '')
      else begin
        Caption := FormatUninstallMessage('UninstallClean', Fields[2], Fields[3], Fields[4]);
        SetUninstallProgress(8 + (Percent * 82) div 100, Caption);
      end;
    end;
  end else if Fields[0] = 'STAGE' then begin
    if GetArrayLength(Fields) >= 4 then begin
      if Fields[2] = 'start' then
        SetUninstallStage('UninstallCleanStart', Fields[1], Fields[3], '', 10)
      else if Fields[2] = 'done' then
        Log('Uninstall stage ' + Fields[1] + ': elapsedMs=' + Fields[3]);
    end;
  end else if Fields[0] = 'ERROR' then
    Log('Uninstall cleanup error: ' + S);
end;

function RunUninstallCleanup(const AppDir: String): Boolean;
var
  NodeExe, TempNode, ScriptPath, Params: String;
  ExitCode: Integer;
  Started: Cardinal;
  Copied: Boolean;
begin
  Result := False;
  ScriptPath := AppDir + '\scripts\uninstall-cleanup.cjs';
  if not FileExists(ScriptPath) then begin
    Log('Uninstall cleanup helper missing: ' + ScriptPath);
    exit;
  end;
  NodeExe := AppDir + '\node\node.exe';
  if not FileExists(NodeExe) then begin
    Log('Uninstall cleanup helper cannot start: bundled Node is missing');
    exit;
  end;
  // Run from a private copy so the helper may delete {app}\node completely.
  TempNode := ExpandConstant('{tmp}\ClowderUninstallNode.exe');
  Copied := FileCopy(NodeExe, TempNode, False);
  if Copied then NodeExe := TempNode;
  Params := '"' + ScriptPath + '" --app "' + AppDir + '"';
  if not Copied then Params := Params + ' --running-node "' + NodeExe + '"';
  Started := UninstallTickCount;
  ExitCode := -1;
  try
    Result := ExecAndLogOutput(NodeExe, Params, AppDir, SW_HIDE,
      ewWaitUntilTerminated, ExitCode, @UninstallCleanupOutput);
  except
    Result := False;
    Log('Uninstall cleanup exception: ' + GetExceptionMessage);
  end;
  Log('Uninstall stage cleanup-helper: elapsedMs=' +
    IntToStr(UninstallTickCount - Started) + ', exit=' + IntToStr(ExitCode) +
    ', copiedNode=' + IntToStr(Ord(Copied)));
  if (not Result) or (ExitCode <> 0) then begin
    Log('Uninstall stage cleanup-helper: failed; Inno fallback will remove the payload');
    Result := False;
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  AppDir: String;
  Started: Cardinal;
begin
  if CurUninstallStep = usUninstall then begin
    AppDir := ExpandConstant('{app}');
    Started := UninstallTickCount;
    Log('Uninstall stage ui-first-frame: formElapsedMs=' +
      IntToStr(Started - UninstallFormCreatedAt) + ', processElapsedMs=' +
      IntToStr(Started - UninstallProcessStartedAt));
    SetUninstallStage('UninstallStopping', '', '', '', 3);
    if not RunUninstallStop(AppDir) then
      Log('Uninstall stage stop-script: ' + CustomMessage('UninstallStopFailed'));
    SetUninstallStage('UninstallUnlink', '', '', '', 7);
    if not RemoveScriptsJunction(AppDir) then
      Log('Uninstall stage junction-unlink: continuing; helper unlinks before deletion');
    SetUninstallStage('UninstallCleanup', '', '', '', 9);
    if not RunUninstallCleanup(AppDir) then
      Log('Uninstall stage cleanup-helper: falling back to [UninstallDelete]');
    SetUninstallStage('UninstallFinalizing', '', '', '', 92);
    Log('Uninstall stage custom-cleanup: elapsedMs=' +
      IntToStr(UninstallTickCount - Started));
  end else if CurUninstallStep = usPostUninstall then begin
    SetUninstallStage('UninstallComplete', '', '', '', 100);
    Log('Uninstall stage complete: totalElapsedMs=' +
      IntToStr(UninstallTickCount - UninstallProcessStartedAt));
  end;
end;
