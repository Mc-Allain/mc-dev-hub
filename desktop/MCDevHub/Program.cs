using System;
using System.Linq;
using System.Threading;
using Avalonia;

namespace MCDevHub;

internal static class Program
{
    const string InstanceName = "MCDevHub.SingleInstance";
    public static EventWaitHandle? ShowSignal;
    public static bool StartMinimized;

    [STAThread]
    public static int Main(string[] args)
    {
        // Only one launcher app at a time: a second start just brings the first one forward.
        using var mutex = new Mutex(true, InstanceName, out bool first);
        ShowSignal = new EventWaitHandle(false, EventResetMode.AutoReset, InstanceName + ".Show");
        if (!first)
        {
            ShowSignal.Set();
            return 0;
        }

        StartMinimized = args.Contains("--minimized");
        // anything that would end the app is written down first, so a crash can be traced afterwards
        AppDomain.CurrentDomain.UnhandledException += (_, e) => LogError("Unhandled (the app stops)", e.ExceptionObject as Exception);
        System.Threading.Tasks.TaskScheduler.UnobservedTaskException += (_, e) => { LogError("Background task", e.Exception); e.SetObserved(); };
        return BuildAvaloniaApp().StartWithClassicDesktopLifetime(args, Avalonia.Controls.ShutdownMode.OnExplicitShutdown);
    }

    /// <summary>%APPDATA%\MCDevHub\errors.log: newest errors at the end, trimmed to the last ~200 KB.</summary>
    public static readonly string ErrorLogPath = System.IO.Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "MCDevHub", "errors.log");
    public static void LogError(string where, Exception? ex)
    {
        try
        {
            System.IO.Directory.CreateDirectory(System.IO.Path.GetDirectoryName(ErrorLogPath)!);
            var fi = new System.IO.FileInfo(ErrorLogPath);
            if (fi.Exists && fi.Length > 400_000)
            {
                var keep = System.IO.File.ReadAllText(ErrorLogPath);
                System.IO.File.WriteAllText(ErrorLogPath, keep[^200_000..]);
            }
            System.IO.File.AppendAllText(ErrorLogPath, $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss}] {where}: {ex}\n\n");
        }
        catch { /* logging must never cause a crash itself */ }
    }

    public static AppBuilder BuildAvaloniaApp() =>
        AppBuilder.Configure<App>()
            .UsePlatformDetect()
            .WithInterFont()
            .LogToTrace();
}
