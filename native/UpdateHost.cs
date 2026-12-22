// Stable local entry points for Explorer and MCP. Release payloads are immutable.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

internal static class UpdateHost {
    static readonly string Root = AppDomain.CurrentDomain.BaseDirectory;
    static readonly string Queue = Path.Combine(Root, ".pdfnoter-updates");
    static readonly Regex Slot = new Regex(@"^[0-9]+\.[0-9]+\.[0-9]+-[a-f0-9]{64}\z");
#if MCP
    const string ProgramName = "PDFNoterMCP";
#else
    const string ProgramName = "PDFNoter";
#endif
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool MoveFileEx(string from, string to, int flags);
    [DllImport("user32.dll")] static extern bool AllowSetForegroundWindow(int pid);

    static string[] ReadState() {
        var state = File.ReadAllLines(Path.Combine(Queue,"state"), Encoding.ASCII);
        if (state.Length != 3 || state[0] == "") throw new IOException("更新状态不完整。");
        foreach (var key in state)
            if (key != "" && key != "legacy" && !Slot.IsMatch(key)) throw new IOException("更新版本标识无效。");
        return state;
    }
    static void WriteState(string[] state) {
        string tmp = Path.Combine(Queue,Guid.NewGuid().ToString("N")+".tmp");
        try {
            File.WriteAllText(tmp,string.Join("\n",state)+"\n",Encoding.ASCII);
            if (!MoveFileEx(tmp,Path.Combine(Queue,"state"),9))
                throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        } finally { File.Delete(tmp); }
    }
    static FileStream LockQueue() {
        var f = new FileStream(Path.Combine(Queue,"queue.lock"),FileMode.OpenOrCreate,FileAccess.ReadWrite,FileShare.ReadWrite);
        var timer = Stopwatch.StartNew();
        try {
            while (true) {
                try { f.Lock(0,1); return f; }
                catch (IOException) { if (timer.Elapsed.TotalSeconds>=120) throw; Thread.Sleep(50); }
            }
        } catch { f.Dispose(); throw; }
    }
    static bool ReaderRunning() {
        try {
            using (File.Open(Path.Combine(Queue,"reader.use"),FileMode.Open,FileAccess.ReadWrite,FileShare.None)) {}
            // A legacy desktop or a child whose entry process was interrupted
            // still owns the original launcher's byte-range lock.
            string path = Path.Combine(Root,"data","launcher.lock");
            if (File.Exists(path)) using (var f = File.Open(path,FileMode.Open,FileAccess.ReadWrite,FileShare.ReadWrite)) f.Lock(0,1);
            return false;
        } catch (IOException) { return true; }
    }
    static string Hash(string path) {
        using (var sha=SHA256.Create())
        using (var stream=File.OpenRead(path))
            return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-","").ToLowerInvariant();
    }
    static Dictionary<string,object> Manifest(string key) {
        string dir=Path.Combine(Queue,key), manifest=Path.Combine(dir,"release-manifest.json");
        if (Hash(manifest)!=key.Substring(key.IndexOf('-')+1)) throw new IOException("版本清单校验失败。");
        return new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(File.ReadAllText(manifest,Encoding.UTF8));
    }
    static bool CanHandoff(string key) {
        object protocol;
        return key!="legacy" && Manifest(key).TryGetValue("readerHandoff",out protocol) && Object.Equals(protocol,1);
    }
    static void Verify(string key) {
        string dir=Path.Combine(Queue,key);
        var data=Manifest(key);
        var files=(Dictionary<string,object>)data["files"];
        foreach (var pair in files) {
            string name=pair.Key;
            if (!(name=="PDFNoter.exe" || name=="PDFNoterMCP.exe" || name.StartsWith("_internal/",StringComparison.Ordinal) ||
                  name.StartsWith("browser/",StringComparison.Ordinal) || name.StartsWith("licenses/",StringComparison.Ordinal))) continue;
            string path=Path.GetFullPath(Path.Combine(dir,name));
            if (!path.StartsWith(dir+Path.DirectorySeparatorChar,StringComparison.OrdinalIgnoreCase) ||
                Hash(path)!=(string)pair.Value) throw new IOException("更新文件校验失败："+name);
        }
    }
    static void Log(string message) {
        try { File.AppendAllText(Path.Combine(Queue,"update.log"),DateTime.Now.ToString("s")+" "+message+Environment.NewLine); }
        catch (IOException) {}
    }
    static string Arguments() {
        // Preserve the caller's raw quoting, including non-ASCII Explorer paths.
        string raw=Environment.CommandLine.TrimStart();
        int end=raw[0]=='"' ? raw.IndexOf('"',1)+1 : raw.IndexOfAny(new char[]{' ','\t'});
        return end<0 ? "" : raw.Substring(end).TrimStart();
    }
    static bool ReaderStart(string[] args) {
#if MCP
        return false;
#else
        foreach (string arg in args)
            if (arg=="--server" || arg=="--picker-worker" || arg=="--translation-worker" || arg=="--note-sync-worker" ||
                arg.StartsWith("--file-dialog",StringComparison.Ordinal) || arg=="--diagnostics") return false;
        return true;
#endif
    }
    static async Task ForwardInput(Process child) {
        try {
            using (var output=child.StandardInput.BaseStream) {
                var input=Console.OpenStandardInput();
                var buffer=new byte[8192];
                int n;
                while ((n=await input.ReadAsync(buffer,0,buffer.Length).ConfigureAwait(false))>0) {
                    await output.WriteAsync(buffer,0,n).ConfigureAwait(false);
                    await output.FlushAsync().ConfigureAwait(false);
                }
            }
        } catch (IOException) {} catch (ObjectDisposedException) {}
    }
    static int RunAttempt(string[] args, out bool retry) {
        retry=false;
        bool reader=ReaderStart(args), promoted=false, handoff=false;
        string chosen=null, previous=null, ready=null;
        FileStream readerLease=null, versionLease=null;
        try {
            using (LockQueue()) {
                var state=ReadState();
                chosen=state[0];
                if (reader && state[1]!="") {
                    string next=state[1];
                    bool running=ReaderRunning();
                    if (running && CanHandoff(chosen)) handoff=true;
                    else {
                        try {
                            if (!running || CanHandoff(next)) {
                                Verify(next);
                                chosen=next;
                                handoff=running;
                                promoted=!running;
                            }
                        } catch (Exception e) {
                            Log("保留当前版本："+e.Message);
                            state[1]="";
                            WriteState(state);
                        }
                    }
                    if (promoted) {
                        previous=state[0]; state[2]=previous; state[0]=next; state[1]="";
                        WriteState(state);
                    }
                }
                // A forwarding attempt cannot start a desktop or keep the outgoing reader alive.
                if (reader && !handoff) readerLease=File.Open(Path.Combine(Queue,"reader.use"),FileMode.Open,FileAccess.Read,FileShare.Read);
                if (chosen!="legacy") versionLease=File.Open(Path.Combine(Queue,chosen,"use.lock"),FileMode.Open,FileAccess.Read,FileShare.Read);
            }
            string executable=chosen=="legacy" ? Path.Combine(Root,ProgramName+".legacy.exe") : Path.Combine(Queue,chosen,ProgramName+".exe");
            var start=new ProcessStartInfo(executable,Arguments()) {
                UseShellExecute=false, CreateNoWindow=true,
                RedirectStandardInput=true, RedirectStandardOutput=true, RedirectStandardError=true
            };
            start.EnvironmentVariables["PDF_NOTER_INSTALL_ROOT"]=Root;
            if (String.IsNullOrEmpty(start.EnvironmentVariables["PDF_NOTER_OCR_DIR"]))
                start.EnvironmentVariables["PDF_NOTER_OCR_DIR"]=Path.Combine(Root,"ocr");
            start.EnvironmentVariables.Remove("PDF_NOTER_HANDOFF_ONLY");
            if (handoff) start.EnvironmentVariables["PDF_NOTER_HANDOFF_ONLY"]="1";
            if (promoted) {
                ready=Path.Combine(Queue,"boot-"+Guid.NewGuid().ToString("N"));
                start.EnvironmentVariables["PDF_NOTER_UPDATE_READY"]=ready;
            }
            using (var child=Process.Start(start)) {
                if (reader) AllowSetForegroundWindow(child.Id);
                var output=child.StandardOutput.BaseStream.CopyToAsync(Console.OpenStandardOutput());
                var errors=child.StandardError.BaseStream.CopyToAsync(Console.OpenStandardError());
                var input=ForwardInput(child);
                child.WaitForExit();
                Task.WaitAll(output,errors);
                GC.KeepAlive(input);
                if (handoff && child.ExitCode==75) { retry=true; return 0; }
                if (child.ExitCode==0 || !promoted || File.Exists(ready)) return child.ExitCode;
                throw new IOException("启动失败，退出码 "+child.ExitCode);
            }
        } catch (Exception e) {
            if (!promoted || previous==null || (ready!=null && File.Exists(ready))) throw;
            using (LockQueue()) {
                var state=ReadState();
                if (state[0]!=chosen) throw;
                state[0]=previous; state[2]=""; WriteState(state);
            }
            Log("回退到 "+previous+"："+e.Message);
        } finally {
            if (versionLease!=null) versionLease.Dispose();
            if (readerLease!=null) readerLease.Dispose();
            if (ready!=null) File.Delete(ready);
        }
        retry=true; // The failed activation was rolled back.
        return 0;
    }
    static int Run(string[] args) {
        var timer=Stopwatch.StartNew();
        while (true) {
            bool retry;
            int result=RunAttempt(args,out retry);
            if (!retry) return result;
            if (timer.Elapsed.TotalSeconds>=120 && ReaderRunning())
                throw new IOException("旧窗口仍在退出，请稍后重新打开。");
            // Wait outside both leases. Concurrent opens can forward to the winning new desktop.
            for (int i=0; i<10 && ReaderRunning(); ++i) Thread.Sleep(100);
        }
    }
    static int Main(string[] args) {
        try { return Run(args); }
        catch (Exception e) {
            Log(e.ToString());
#if MCP
            Console.Error.WriteLine(e.Message);
#else
            if (Array.IndexOf(args,"--note-sync-worker")<0) System.Windows.Forms.MessageBox.Show(e.Message,"PDF Noter");
#endif
            return 1;
        }
    }
}
