using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using SkiaSharp;

namespace VRCX.VrOverlay
{
    /// <summary>
    /// Owns one native VR overlay: the state machine, the SkiaSharp renderer and the combined 1024x1536 BGRA frame
    /// in the same top-down layout the Electron offscreen page used to produce (<see cref="VrOverlayRenderer"/>).
    /// The VR thread drains the AppApi queue into <see cref="ApplyEvent"/> / <see cref="DrainQueue"/>, calls
    /// <see cref="UpdateStats"/> on its stats tick and renders with <see cref="RenderIfDirty"/>. Not thread-safe:
    /// one thread (the VR overlay thread) owns every call after construction.
    /// </summary>
    public sealed class VrOverlayHost : IDisposable
    {
        private VrOverlayState _state = new VrOverlayState();
        private readonly VrOverlayAssets _assets;
        private readonly VrOverlayRenderer _renderer;
        private readonly SKBitmap _bitmap;
        private readonly SKCanvas _canvas;
        private readonly byte[] _frameBytes =
            new byte[VrOverlayRenderer.SharedWidth * VrOverlayRenderer.SharedHeight * 4];
        private bool _dirty = true;
        private int _frameVersion;
        private long _lastRenderNowMs = long.MinValue;
        // Cap continuous animation redraws to ~30 fps even though the VR thread loops every millisecond.
        private const long AnimationFrameMs = 33;
        private string _lastDevicesSignature;
        private string _lastClock = string.Empty;
        private string _lastLocationTimer = string.Empty;
        private string _lastOnlineForTimer = string.Empty;
        private string _lastCpuUsage = "0";
        private string _lastPcUptime = string.Empty;

        public VrOverlayHost(VrOverlayAssets assets = null)
        {
            _assets = assets ?? new VrOverlayAssets();
            _renderer = new VrOverlayRenderer(_assets);
            _state.Translate = key => _assets.Translate(_state.Config.AppLanguage, key);
            _state.LanguageChanged = language =>
            {
                _state.Translate = key => _assets.Translate(language, key);
            };
            _bitmap = new SKBitmap(new SKImageInfo(
                VrOverlayRenderer.SharedWidth,
                VrOverlayRenderer.SharedHeight,
                SKColorType.Bgra8888,
                SKAlphaType.Premul));
            _canvas = new SKCanvas(_bitmap);
            _lastClock = _state.CurrentTime;
            _lastLocationTimer = _state.LastLocationTimer;
            _lastOnlineForTimer = _state.OnlineForTimer;
            _lastCpuUsage = _state.CpuUsage;
            _lastPcUptime = _state.PcUptime;
        }

        public VrOverlayState State => _state;

        public VrOverlayAssets Assets => _assets;

        /// <summary>The top-down BGRA frame at the shared 1024x1536 layout, valid once <see cref="FrameVersion"/> is above 0.</summary>
        public byte[] FrameBytes => _frameBytes;

        /// <summary>Increases on every <see cref="RenderIfDirty"/> that drew a frame, starting at 1.</summary>
        public int FrameVersion => _frameVersion;

        public bool IsDirty => _dirty;

        /// <summary>Applies one <c>AppApi.ExecuteVrOverlayFunction</c> event; returns whether it was handled.</summary>
        public bool ApplyEvent(string function, string json, long nowMs)
        {
            if (!_state.Apply(function, json, nowMs))
                return false;
            _dirty = true;
            return true;
        }

        /// <summary>Drains the <c>VRCXVRElectron</c> overlay function queue into the state. Returns the events handled.</summary>
        public int DrainQueue(ConcurrentQueue<KeyValuePair<string, string>> queue, long nowMs)
        {
            if (queue == null)
                return 0;
            var count = 0;
            while (queue.TryDequeue(out var item))
            {
                if (_state.Apply(item.Key, item.Value, nowMs))
                    _dirty = true;
                count++;
            }
            return count;
        }

        /// <summary>
        /// Runs the old overlay page's 500 ms stats loop: clock, timers, CPU/uptime and VR devices. Marks the host
        /// dirty only when one of the displayed values changed.
        /// </summary>
        public void UpdateStats(
            DateTimeOffset nowLocal,
            long nowMs,
            IEnumerable<string[]> devices,
            float cpuPercent,
            double uptimeMs)
        {
            _state.UpdateClock(nowLocal);
            if (_state.CurrentTime != _lastClock)
            {
                _lastClock = _state.CurrentTime;
                _dirty = true;
            }

            if (_state.Config.HideDevicesFromFeed)
            {
                if (_lastDevicesSignature != "[hidden]")
                {
                    _lastDevicesSignature = "[hidden]";
                    _state.UpdateDevices(Array.Empty<string[]>());
                    _dirty = true;
                }
            }
            else
            {
                var signature = DevicesSignature(devices);
                if (signature != _lastDevicesSignature)
                {
                    _lastDevicesSignature = signature;
                    _state.UpdateDevices(devices);
                    _dirty = true;
                }
            }

            if (_state.Config.VrOverlayCpuUsage)
            {
                _state.SetCpuUsage(cpuPercent);
                if (_state.CpuUsage != _lastCpuUsage)
                {
                    _lastCpuUsage = _state.CpuUsage;
                    _dirty = true;
                }
            }
            else if (_lastCpuUsage != "0")
            {
                _lastCpuUsage = "0";
                _dirty = true;
            }

            if (_state.Config.PcUptimeOnFeed)
            {
                _state.SetPcUptime(uptimeMs);
                if (_state.PcUptime != _lastPcUptime)
                {
                    _lastPcUptime = _state.PcUptime;
                    _dirty = true;
                }
            }
            else if (_lastPcUptime.Length > 0)
            {
                _lastPcUptime = string.Empty;
                _dirty = true;
            }

            _state.Tick(nowMs);
            if (_state.LastLocationTimer != _lastLocationTimer)
            {
                _lastLocationTimer = _state.LastLocationTimer;
                _dirty = true;
            }
            if (_state.OnlineForTimer != _lastOnlineForTimer)
            {
                _lastOnlineForTimer = _state.OnlineForTimer;
                _dirty = true;
            }
        }

        /// <summary>Renders when state changed, or at the animation frame tick while something is animating.</summary>
        public bool RenderIfDirty()
        {
            return RenderIfDirty(_state.NowMs);
        }

        /// <summary>
        /// Advances the notification/marquee/spinner clock to <paramref name="nowMs"/> and renders the combined
        /// frame when state changed or when a continuous animation needs a new frame. Animation redraws are capped
        /// at roughly 30 fps; event-driven changes always render immediately.
        /// </summary>
        public bool RenderIfDirty(long nowMs)
        {
            if (_state.Advance(nowMs))
                _dirty = true;
            var animating = _state.HasContinuousAnimation(nowMs);
            if (!_dirty)
            {
                if (!animating)
                    return false;
                if (_lastRenderNowMs != long.MinValue && nowMs - _lastRenderNowMs < AnimationFrameMs)
                    return false;
            }
            _canvas.Clear(SKColors.Transparent);
            _renderer.RenderShared(_state, _canvas);
            _canvas.Flush();
            Marshal.Copy(_bitmap.GetPixels(), _frameBytes, 0, _frameBytes.Length);
            _frameVersion++;
            _dirty = false;
            _lastRenderNowMs = nowMs;
            return true;
        }

        /// <summary>Drops per-overlay state when the overlay is deactivated, like the old page being closed.</summary>
        public void Reset()
        {
            var previous = _state;
            var next = new VrOverlayState
            {
                CurrentCulture = previous.CurrentCulture,
                Translate = previous.Translate,
                SystemMonitorToggleRequested = previous.SystemMonitorToggleRequested,
                LanguageChanged = previous.LanguageChanged
            };
            _state = next;
            _lastDevicesSignature = null;
            _lastClock = next.CurrentTime;
            _lastLocationTimer = next.LastLocationTimer;
            _lastOnlineForTimer = next.OnlineForTimer;
            _lastCpuUsage = next.CpuUsage;
            _lastPcUptime = next.PcUptime;
            _lastRenderNowMs = long.MinValue;
            _dirty = true;
        }

        public void Dispose()
        {
            _canvas.Dispose();
            _bitmap.Dispose();
            _renderer.Dispose();
            _assets.Dispose();
        }

        private static string DevicesSignature(IEnumerable<string[]> devices)
        {
            if (devices == null)
                return "[]";
            var builder = new StringBuilder();
            builder.Append('[');
            foreach (var device in devices)
            {
                if (device == null)
                {
                    builder.Append("null;");
                    continue;
                }
                builder.Append(string.Join("\u001f", device));
                builder.Append('\u001e');
            }
            builder.Append(']');
            return builder.ToString();
        }
    }
}
