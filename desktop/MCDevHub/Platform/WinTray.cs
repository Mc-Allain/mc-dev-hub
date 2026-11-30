#if WINDOWS
using System;
using System.Drawing;
using System.IO;
using System.Windows.Forms;

namespace MCDevHub.Platform;

/// <summary>
/// The tray icon and its right-click menu, done with Windows' own tray icon and menu (WinForms).
/// Avalonia 11's tray menu on Windows is an Avalonia window holding a menu; when that window closes (e.g. after
/// "Open MC Dev Hub"), Avalonia can detach the menu twice and throw "DefaultMenuInteractionHandler is not attached
/// to the menu", which ends the whole app. A native menu has none of that.
/// </summary>
internal sealed class WinTray : IDisposable
{
    readonly NotifyIcon _icon;
    readonly ContextMenuStrip _menu;
    readonly ToolStripMenuItem _startStop;

    /// <param name="post">runs an action on the app's UI thread after the menu has closed</param>
    public WinTray(Stream iconStream, Action<Action> post, Action open, Action openBrowser, Action startStop, Action settings, Action quit)
    {
        _menu = new ContextMenuStrip { ShowImageMargin = false };
        ToolStripMenuItem Item(string text, Action act, bool bold = false)
        {
            var it = new ToolStripMenuItem(text);
            if (bold) it.Font = new Font(it.Font, FontStyle.Bold);
            it.Click += (_, _) => post(act); // after the menu closes, never inside its own message handling
            return it;
        }
        _startStop = Item("Stop server", startStop);
        _menu.Items.AddRange(new ToolStripItem[]
        {
            Item("Open MC Dev Hub", open, bold: true),
            Item("Open in browser", openBrowser),
            new ToolStripSeparator(),
            _startStop,
            Item("Launcher settings…", settings),
            new ToolStripSeparator(),
            Item("Quit", quit),
        });

        _icon = new NotifyIcon { Icon = new Icon(iconStream), Text = "MC Dev Hub", ContextMenuStrip = _menu, Visible = true };
        // a left click opens the hub (the right click shows the menu by itself)
        _icon.MouseClick += (_, e) => { if (e.Button == MouseButtons.Left) post(open); };
    }

    public void Update(bool running, string tooltip)
    {
        _startStop.Text = running ? "Stop server" : "Start server";
        _icon.Text = tooltip.Length > 127 ? tooltip[..127] : tooltip; // Windows' limit
    }

    public bool Visible { set => _icon.Visible = value; }

    public void Dispose()
    {
        _icon.Visible = false;
        _icon.Dispose();
        _menu.Dispose();
    }
}
#endif
