using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using Newtonsoft.Json.Linq;
using SkiaSharp;

namespace VRCX.VrOverlay
{
    /// <summary>
    /// Draws the wrist and HMD VR overlays with SkiaSharp from a <see cref="VrOverlayState"/>. This replaces the
    /// offscreen Electron page (src/vr/Vr.vue). The layout constants and colours mirror src/vr/vr.css; the first pass
    /// covers the feed text, devices, now playing, stats, HUD feed, timeout HUD and notifications, with the richer
    /// assets/icons/images to follow.
    /// </summary>
    public sealed class VrOverlayRenderer : IDisposable
    {
        public const int WristWidth = 512;
        public const int WristHeight = 512;
        public const int WristPanelHeight = 510;
        public const int HmdWidth = 1024;
        public const int HmdHeight = 1024;
        public const int SharedWidth = 1024;
        public const int SharedHeight = 1536;

        internal enum VrFontStyle
        {
            Regular,
            Bold,
            Italic,
            BoldItalic
        }

        internal sealed class Span
        {
            public string Text;
            public SKColor Color;
            public float Size;
            public VrFontStyle Style;
            public string FlagRegion;
            public string StatusDot;
            public string Icon;
            public float IconRotation;
            public float IconPixels;
            public float StatusDotPixels;
            public bool LockIcon;
            public bool ArrowRight;
            public float MarginLeft;
            public float MarginRight;

            public Span(string text, SKColor color, float size = 18f, VrFontStyle style = VrFontStyle.Regular)
            {
                Text = text;
                Color = color;
                Size = size;
                Style = style;
            }
        }

        private sealed class TextRun : IDisposable
        {
            public readonly SKFont Font;
            public readonly SKPaint Paint;
            public readonly SKTextAlign Align;

            public TextRun(SKTypeface typeface, float size, SKColor color, SKTextAlign align)
            {
                Font = new SKFont(typeface, size);
                Paint = new SKPaint { Color = color, IsAntialias = true };
                Align = align;
            }

            public float MeasureText(string text)
            {
                return string.IsNullOrEmpty(text) ? 0f : Font.MeasureText(text, Paint);
            }

            public void Dispose()
            {
                Font.Dispose();
                Paint.Dispose();
            }
        }

        private static readonly SKColor StatusOnline = new SKColor(0x67, 0xc2, 0x3a);
        private static readonly SKColor StatusJoinMe = new SKColor(0x00, 0xb8, 0xff);
        private static readonly SKColor StatusAskMe = new SKColor(0xff, 0x95, 0x00);
        private static readonly SKColor StatusBusy = new SKColor(0xff, 0x2c, 0x2c);
        private static readonly SKColor StatusActive = new SKColor(0xf4, 0xe0, 0x5e);
        private static readonly SKColor VrBg = new SKColor(0x18, 0x18, 0x1b);
        private static readonly SKColor VrText = new SKColor(0xe4, 0xe4, 0xe7);
        private static readonly SKColor VrTextSecondary = new SKColor(0xa1, 0xa1, 0xaa);
        private static readonly SKColor VrTextMuted = new SKColor(0x71, 0x71, 0x7a);
        private static readonly SKColor VrTextName = new SKColor(0xd4, 0xd4, 0xd8);
        private static readonly SKColor VrTextFriend = new SKColor(0xfa, 0xfa, 0xfa);
        private static readonly SKColor VrTextFavorite = new SKColor(0xfb, 0xbf, 0x24);
        private static readonly SKColor VrBorder = new SKColor(255, 255, 255, 15);
        private static readonly SKColor VrBorderStrong = new SKColor(255, 255, 255, 31);
        private static readonly SKColor PlatformQuest = new SKColor(0x3d, 0xdc, 0x84);
        private static readonly SKColor PlatformIos = new SKColor(0x8e, 0x8e, 0x93);
        private static readonly SKColor TimeoutRed = new SKColor(0xed, 0x1b, 0x24);
        private static readonly SKColor TrackerWarning = new SKColor(0xfc, 0xfb, 0x00);
        private static readonly SKColor TrackerError = new SKColor(0xfd, 0x44, 0x44);

        private const float DeviceRowHeight = 39f;
        private const float FlagWidth = 20f;
        private const float FlagHeight = 20f * 52f / 72f;
        private const float FlagMargin = 5f;
        private const float LockWidth = 16f;
        private const float LockMargin = 5f;
        private const float StatusDotWidth = 13f;
        private const float StatusDotMargin = 3f;
        private const float ArrowWidth = 16f;
        private const float IconSize = 20f;
        private const float IconMargin = 6f;

        private const string TimeoutPath1 =
            "M68.6,96.5L87,78.1c1.6-1.6,1.6-4.1,0-5.7s-4.1-1.6-5.7,0L62.9,90.9L44.5,72.5l18.4-18.4c1.6-1.6,1.6-4.1,0-5.7c-1.6-1.6-4.1-1.6-5.7,0L38.9,66.8l-6.4-6.4L21.2,71.8C11,82,9.7,97.9,17.4,109.5L0,126.9l8.5,8.5L25.9,118c11.6,7.7,27.5,6.4,37.8-3.8L75,102.9C75,102.9,68.6,96.5,68.6,96.5z";

        private const string TimeoutPath2 =
            "M102.9,75l11.3-11.3c10.3-10.3,11.5-26.1,3.8-37.8l17.4-17.4L126.9,0l-17.4,17.4C97.9,9.7,82,11,71.8,21.2L60.5,32.5C102,74,60.8,32.9,102.9,75z";

        private static readonly SKColor RelaxAlertBackground = new SKColor(0xff, 0xff, 0xff);
        private static readonly SKColor RelaxAlertText = new SKColor(0x44, 0x44, 0x44);
        private static readonly SKColor RelaxAlertBorder = new SKColor(0xde, 0xde, 0xde);
        private static readonly SKColor SunsetAlertBackground = new SKColor(0x07, 0x3b, 0x4c);
        private static readonly SKColor SunsetAlertText = new SKColor(0xff, 0xff, 0xff);

        private readonly SKTypeface _regular;
        private readonly SKTypeface _bold;
        private readonly SKTypeface _italic;
        private readonly SKTypeface _boldItalic;
        private readonly SKPath _timeoutPath1;
        private readonly SKPath _timeoutPath2;
        private readonly VrOverlayAssets _assets;
        private readonly bool _ownsAssets;
        private readonly SKColorFilter _trackerWarningFilter;
        private readonly SKColorFilter _trackerErrorFilter;

        public VrOverlayRenderer(VrOverlayAssets assets = null)
        {
            _assets = assets ?? new VrOverlayAssets();
            _ownsAssets = assets == null;
            _regular = CreateTypeface(new SKFontStyle(SKFontStyleWeight.Normal, SKFontStyleWidth.Normal, SKFontStyleSlant.Upright));
            _bold = CreateTypeface(new SKFontStyle(SKFontStyleWeight.Bold, SKFontStyleWidth.Normal, SKFontStyleSlant.Upright));
            _italic = CreateTypeface(new SKFontStyle(SKFontStyleWeight.Normal, SKFontStyleWidth.Normal, SKFontStyleSlant.Italic));
            _boldItalic = CreateTypeface(new SKFontStyle(SKFontStyleWeight.Bold, SKFontStyleWidth.Normal, SKFontStyleSlant.Italic));
            _timeoutPath1 = SKPath.ParseSvgPathData(TimeoutPath1);
            _timeoutPath2 = SKPath.ParseSvgPathData(TimeoutPath2);
            // Mirrors vr.css's .tracker-warning img / .tracker-error img filters.
            _trackerWarningFilter = SKColorFilter.CreateColorMatrix(BuildTrackerFilterMatrix(2.5f, 1.51f, 221f));
            _trackerErrorFilter = SKColorFilter.CreateColorMatrix(BuildTrackerFilterMatrix(1.6f, 0.88f, 161f));
        }

        private static SKTypeface CreateTypeface(SKFontStyle style)
        {
            return SKTypeface.FromFamilyName(null, style) ?? SKTypeface.Default;
        }

        public void Dispose()
        {
            if (_ownsAssets)
                _assets.Dispose();
            _trackerWarningFilter?.Dispose();
            _trackerErrorFilter?.Dispose();
            _regular?.Dispose();
            _bold?.Dispose();
            _italic?.Dispose();
            _boldItalic?.Dispose();
            _timeoutPath1?.Dispose();
            _timeoutPath2?.Dispose();
        }

        /// <summary>Draws the wrist panel into a 512x512 surface at its top-left corner (512x510 panel).</summary>
        public void RenderWrist(VrOverlayState state, SKCanvas canvas)
        {
            var panel = new SKRect(0, 0, WristWidth, WristPanelHeight);
            var shadow = !state.Config.BackgroundEnabled;
            using (var path = new SKPath())
            {
                path.AddRoundRect(panel, 8f, 8f, SKPathDirection.Clockwise);
                canvas.Save();
                canvas.ClipPath(path, SKClipOperation.Intersect, true);

                if (state.Config.BackgroundEnabled)
                {
                    using var background = new SKPaint { Color = VrBg, Style = SKPaintStyle.Fill };
                    canvas.DrawRect(panel, background);
                }

                var devicesRows = state.Devices.Count == 0 ? 0 : (state.Devices.Count + 9) / 10;
                var devicesHeight = devicesRows == 0 ? 0f : 3f + devicesRows * DeviceRowHeight + 2f;
                var nowHeight = state.NowPlaying.Playing ? 21f + 5f : 0f;
                var statsHeight = 5f + nowHeight + 19f + 19f;
                var contentTop = 6f;
                var contentBottom = panel.Height - 2f;

                DrawWristFeed(state, canvas, contentTop, contentBottom - devicesHeight - statsHeight, shadow);
                var y = contentBottom - devicesHeight - statsHeight;
                if (devicesRows > 0)
                    DrawWristDevices(state, canvas, y, shadow);
                y += devicesHeight;
                DrawWristBottom(state, canvas, y, contentBottom, shadow);
                canvas.Restore();
            }

            using var border = new SKPaint
            {
                Color = VrBorderStrong,
                Style = SKPaintStyle.Stroke,
                StrokeWidth = 1f,
                IsAntialias = true
            };
            canvas.DrawRoundRect(new SKRect(0.5f, 0.5f, WristWidth - 0.5f, WristPanelHeight - 0.5f), 8f, 8f, border);
        }

        /// <summary>Draws the HMD panel into a 1024x1024 surface at its top-left corner.</summary>
        public void RenderHmd(VrOverlayState state, SKCanvas canvas)
        {
            DrawProgressPie(state, canvas);
            DrawHudFeed(state, canvas);
            DrawTimeoutHud(state, canvas);
            DrawNotifications(state, canvas);
        }

        /// <summary>Draws the 1024x1536 combined texture layout the Linux overlay path uploads.</summary>
        public void RenderShared(VrOverlayState state, SKCanvas canvas)
        {
            canvas.Clear(SKColors.Transparent);
            canvas.Save();
            canvas.Translate(0, 0);
            RenderWrist(state, canvas);
            canvas.Restore();
            canvas.Save();
            canvas.Translate(0, 512);
            RenderHmd(state, canvas);
            canvas.Restore();
        }

        private void DrawWristFeed(VrOverlayState state, SKCanvas canvas, float top, float bottom, bool shadow)
        {
            if (bottom <= top || state.WristFeed.Count == 0)
                return;
            const float left = 10f;
            const float right = WristWidth - 10f;
            var rowHeight = 18f * 1.25f;
            var rowCount = (int)Math.Floor((bottom - top) / rowHeight);

            canvas.Save();
            canvas.ClipRect(new SKRect(0, top, WristWidth, bottom));
            for (var i = 0; i < state.WristFeed.Count && i < rowCount; i++)
            {
                var rowTop = top + i * rowHeight;
                if (i % 2 == 1)
                {
                    using var alt = new SKPaint { Color = new SKColor(255, 255, 255, 4), Style = SKPaintStyle.Fill };
                    canvas.DrawRect(new SKRect(0, rowTop, WristWidth, rowTop + rowHeight), alt);
                }
                DrawFeedRow(state, state.WristFeed[i], canvas, left, right, rowTop, rowHeight, shadow);
            }
            canvas.Restore();
        }

        private void DrawFeedRow(
            VrOverlayState state,
            JObject feed,
            SKCanvas canvas,
            float left,
            float right,
            float top,
            float rowHeight,
            bool shadow)
        {
            var createdAt = feed["created_at"].Long();
            if (createdAt != 0)
            {
                using var timePaint = Paint(14f, VrTextMuted, VrFontStyle.Bold);
                var time = FormatTime(createdAt, state.CurrentCulture, state.Config.DtHour12);
                var timeWidth = timePaint.MeasureText(time);
                if (timeWidth + 6f < right - left)
                {
                    var baseline = CenteredBaseline(timePaint, top, rowHeight);
                    DrawText(canvas, time, left, baseline, timePaint, shadow);
                    left += timeWidth + 6f;
                }
            }

            var spans = new List<Span>();
            AppendWristFeedSpans(feed, state.Config.MinimalFeed, spans);
            DrawSpans(canvas, spans, left, right, top, rowHeight, shadow, false);
        }

        private void DrawSpans(
            SKCanvas canvas,
            List<Span> spans,
            float left,
            float right,
            float top,
            float rowHeight,
            bool shadow,
            bool alignRight)
        {
            if (spans.Count == 0)
                return;
            var total = 0f;
            foreach (var span in spans)
                total += MeasureSpan(span);
            if (alignRight)
                left = Math.Max(left, right - total);

            canvas.Save();
            canvas.ClipRect(new SKRect(left, top, right, top + rowHeight + 1f));
            var x = left;
            var lastWasIcon = false;
            foreach (var span in spans)
            {
                x += span.MarginLeft;
                if (!string.IsNullOrEmpty(span.Icon))
                {
                    if (lastWasIcon)
                        x -= 2f;
                    var iconSize = span.IconPixels > 0f ? span.IconPixels : IconSize;
                    VrLucideIcons.Draw(canvas, span.Icon, x, top + (rowHeight - iconSize) / 2f, iconSize, span.Color, span.IconRotation);
                    x += iconSize + span.MarginRight;
                    lastWasIcon = true;
                    continue;
                }
                lastWasIcon = false;
                if (!string.IsNullOrEmpty(span.FlagRegion))
                {
                    var dest = new SKRect(x, top + (rowHeight - FlagHeight) / 2f, x + FlagWidth, top + (rowHeight + FlagHeight) / 2f);
                    _assets.TryDrawRegionFlag(canvas, span.FlagRegion, dest);
                    x += FlagWidth + FlagMargin;
                    continue;
                }
                if (!string.IsNullOrEmpty(span.StatusDot))
                {
                    using var dotPaint = new SKPaint { Color = StatusDotColor(span.StatusDot), IsAntialias = true, Style = SKPaintStyle.Fill };
                    var dotSize = span.StatusDotPixels > 0f ? span.StatusDotPixels : StatusDotWidth;
                    var radius = dotSize / 2f;
                    canvas.DrawCircle(x + radius, top + rowHeight / 2f, radius, dotPaint);
                    x += dotSize + span.MarginRight;
                    continue;
                }
                if (span.ArrowRight)
                {
                    DrawArrowRight(canvas, x + 2f, top + (rowHeight - ArrowWidth) / 2f, span.Color, shadow);
                    x += ArrowWidth + 2f;
                    continue;
                }
                if (span.LockIcon)
                {
                    DrawLockIcon(canvas, x + LockMargin, top + (rowHeight - LockWidth) / 2f, span.Color, shadow);
                    x += LockWidth + LockMargin;
                    continue;
                }
                using var paint = Paint(span.Size, span.Color, span.Style);
                var baseline = CenteredBaseline(paint, top, rowHeight);
                DrawText(canvas, span.Text, x, baseline, paint, shadow);
                x += paint.MeasureText(span.Text) + span.MarginRight;
            }
            canvas.Restore();
        }

        private float MeasureSpan(Span span)
        {
            var width = 0f;
            if (!string.IsNullOrEmpty(span.Icon))
                width = (span.IconPixels > 0f ? span.IconPixels : IconSize) + span.MarginRight;
            else if (!string.IsNullOrEmpty(span.FlagRegion))
                width = FlagWidth + FlagMargin;
            else if (!string.IsNullOrEmpty(span.StatusDot))
                width = (span.StatusDotPixels > 0f ? span.StatusDotPixels : StatusDotWidth) + span.MarginRight;
            else if (span.ArrowRight)
                width = ArrowWidth + 2f;
            else if (span.LockIcon)
                width = LockWidth + LockMargin;
            else
            {
                using var paint = Paint(span.Size, span.Color, span.Style);
                width = paint.MeasureText(span.Text) + span.MarginRight;
            }
            return span.MarginLeft + width;
        }

        private static SKColor StatusDotColor(string status)
        {
            switch (status)
            {
                case "active":
                    return StatusOnline;
                case "join me":
                    return StatusJoinMe;
                case "ask me":
                    return StatusAskMe;
                case "busy":
                    return StatusBusy;
                default:
                    return new SKColor(0x80, 0x80, 0x80);
            }
        }

        private static void DrawArrowRight(SKCanvas canvas, float x, float y, SKColor color, bool shadow)
        {
            using var paint = new SKPaint
            {
                Color = color,
                IsAntialias = true,
                Style = SKPaintStyle.Stroke,
                StrokeWidth = 1.8f,
                StrokeCap = SKStrokeCap.Round,
                StrokeJoin = SKStrokeJoin.Round
            };
            canvas.DrawLine(x + 1f, y + 8f, x + 14f, y + 8f, paint);
            canvas.DrawLine(x + 9f, y + 3f, x + 14f, y + 8f, paint);
            canvas.DrawLine(x + 9f, y + 13f, x + 14f, y + 8f, paint);
        }

        private static void DrawLockIcon(SKCanvas canvas, float x, float y, SKColor color, bool shadow)
        {
            using var body = new SKPaint { Color = color, IsAntialias = true, Style = SKPaintStyle.Fill };
            canvas.DrawRoundRect(new SKRect(x, y + 7f, x + 14f, y + 16f), 2f, 2f, body);
            using var shackle = new SKPaint
            {
                Color = color,
                IsAntialias = true,
                Style = SKPaintStyle.Stroke,
                StrokeWidth = 2f,
                StrokeCap = SKStrokeCap.Round
            };
            using var path = new SKPath();
            path.MoveTo(x + 3f, y + 8f);
            path.LineTo(x + 3f, y + 5.5f);
            path.ArcTo(new SKRect(x + 3f, y + 1.5f, x + 11f, y + 8f), 180f, 180f, false);
            path.LineTo(x + 11f, y + 8f);
            canvas.DrawPath(path, shackle);
        }

        private void DrawWristDevices(VrOverlayState state, SKCanvas canvas, float top, bool shadow)
        {
            var rows = (state.Devices.Count + 9) / 10;
            canvas.Save();
            canvas.ClipRect(new SKRect(0, top, WristWidth, top + 3f + rows * DeviceRowHeight + 2f));
            for (var i = 0; i < state.Devices.Count; i++)
            {
                var device = state.Devices[i];
                var kind = device.Length > 0 ? device[0] : string.Empty;
                var status = device.Length > 1 ? device[1] : string.Empty;
                var chargeState = device.Length > 2 ? device[2] : string.Empty;
                var value = device.Length > 3 ? device[3] : string.Empty;
                var trackClass = TrackingClass(device.Length > 4 ? device[4] : string.Empty);
                var color = trackClass == "tracker-error"
                    ? TrackerError
                    : trackClass == "tracker-warning"
                        ? TrackerWarning
                        : VrTextSecondary;
                var display = kind == "base"
                    ? (value == "100" ? string.Empty : $"{value}x")
                    : $"{value}%";
                var cellX = 10f + (i % 10) * 48f;
                var cellTop = top + 3f + (i / 10) * DeviceRowHeight;
                var icon = _assets.GetImage(VrOverlayAssets.GetDeviceIconPath(kind, status, chargeState, value));
                if (icon != null)
                {
                    var width = 20f * icon.Width / Math.Max(1, icon.Height);
                    var left = cellX + (48f - width) / 2f;
                    var filter = trackClass == "tracker-error"
                        ? _trackerErrorFilter
                        : trackClass == "tracker-warning"
                            ? _trackerWarningFilter
                            : null;
                    using var iconPaint = new SKPaint
                    {
                        Color = new SKColor(255, 255, 255, 230),
                        ColorFilter = filter,
                        IsAntialias = true
                    };
                    canvas.DrawBitmap(
                        icon,
                        new SKRect(left, cellTop, left + width, cellTop + 20f),
                        new SKSamplingOptions(SKFilterMode.Linear, SKMipmapMode.None),
                        iconPaint);
                    if (!string.IsNullOrEmpty(display))
                    {
                        using var valuePaint = Paint(14f, color, VrFontStyle.Bold, SKTextAlign.Center);
                        var baseline = CenteredBaseline(valuePaint, cellTop + 21f, 16f);
                        DrawText(canvas, display, cellX + 24f, baseline, valuePaint, shadow);
                    }
                }
                else
                {
                    var label = DeviceLabel(kind);
                    using var labelPaint = Paint(10f, VrTextMuted, VrFontStyle.Bold, SKTextAlign.Center);
                    using var valuePaint = Paint(13f, color, VrFontStyle.Bold, SKTextAlign.Center);
                    DrawText(canvas, label, cellX + 24f, cellTop + 11f, labelPaint, shadow);
                    DrawText(canvas, display, cellX + 24f, cellTop + 27f, valuePaint, shadow);
                }
            }
            canvas.Restore();
        }

        private static string DeviceLabel(string kind)
        {
            switch (kind)
            {
                case "headset":
                    return "HMD";
                case "leftController":
                    return "L";
                case "rightController":
                    return "R";
                case "controller":
                    return "CTRL";
                case "tracker":
                    return "TRK";
                case "base":
                    return "BS";
                default:
                    return kind ?? string.Empty;
            }
        }

        private static string TrackingClass(string status)
        {
            switch (status)
            {
                case "Uninitialized":
                case "Calibrating_OutOfRange":
                case "Fallback_RotationOnly":
                    return "tracker-error";
                case "Calibrating_InProgress":
                case "Running_OutOfRange":
                    return "tracker-warning";
                default:
                    return string.Empty;
            }
        }

        private void DrawWristBottom(VrOverlayState state, SKCanvas canvas, float top, float bottom, bool shadow)
        {
            const float left = 10f;
            const float right = WristWidth - 10f;
            var innerWidth = right - left;
            var y = top + 3f;

            if (state.NowPlaying.Playing)
            {
                using var namePaint = Paint(18f, VrText, VrFontStyle.Regular);
                using var remainingPaint = Paint(18f, VrTextSecondary, VrFontStyle.Regular, SKTextAlign.Right);
                var remaining = state.NowPlaying.RemainingText ?? string.Empty;
                var remainingWidth = remainingPaint.MeasureText(remaining);
                DrawText(canvas, remaining, right, y + 18f, remainingPaint, shadow);
                canvas.Save();
                canvas.ClipRect(new SKRect(left, y, Math.Max(left, right - remainingWidth - 10f), y + 21f));
                DrawText(canvas, state.NowPlaying.Name ?? string.Empty, left, y + 18f, namePaint, shadow);
                canvas.Restore();

                var pct = Math.Max(0d, Math.Min(100d, state.NowPlaying.Percentage));
                if (pct > 0)
                {
                    var barWidth = (float)(innerWidth * pct / 100d);
                    using var bar = new SKPaint
                    {
                        Color = new SKColor(255, 255, 255, (byte)(230 * 255 / 255)),
                        IsAntialias = true
                    };
                    canvas.DrawRoundRect(new SKRect(left + 5f, y + 21f, left + 5f + barWidth, y + 24f), 2f, 2f, bar);
                }
                y += 26f;
            }

            using var statsPaint = Paint(16f, VrTextSecondary, VrFontStyle.Regular);
            var line1 = y + 19f;
            if (!state.Config.MinimalFeed && state.LastLocation.PlayerList.Count > 0)
            {
                var players = $"{T(state, "vr.status.players", "Players:")} {state.LastLocation.PlayerList.Count}";
                var x = DrawText(canvas, players, left, line1 - 4f, statsPaint, shadow);
                if (state.LastLocation.FriendList.Count > 0)
                {
                    using var friendsPaint = Paint(14f, VrTextSecondary, VrFontStyle.Bold);
                    DrawText(canvas, $"({state.LastLocation.FriendList.Count})", x + 5f, line1 - 4f, friendsPaint, shadow);
                }
            }

            var timers = new List<string>();
            if (!state.Config.MinimalFeed)
                timers.Add($"{T(state, "vr.status.timer", "Timer:")} {state.LastLocationTimer}".Trim());
            else if (!string.IsNullOrEmpty(state.LastLocationTimer))
                timers.Add(state.LastLocationTimer);
            if (!string.IsNullOrEmpty(state.OnlineForTimer))
                timers.Add(state.OnlineForTimer);
            if (!string.IsNullOrEmpty(state.PcUptime))
                timers.Add(state.PcUptime);
            var timerText = string.Join(" | ", timers.Where(t => !string.IsNullOrWhiteSpace(t)));
            using var rightPaint = Paint(16f, VrTextSecondary, VrFontStyle.Regular, SKTextAlign.Right);
            DrawText(canvas, timerText, right, line1 - 4f, rightPaint, shadow);

            var line2 = y + 38f;
            using var smallPaint = Paint(16f, VrTextSecondary, VrFontStyle.Regular);
            var leftX = left;
            if (state.Config.VrOverlayCpuUsage)
            {
                leftX += DrawText(canvas, $"{T(state, "vr.status.cpu", "CPU:")} {state.CpuUsage}%", leftX, line2 - 4f, smallPaint, shadow);
                leftX += 5f;
            }
            leftX += DrawText(canvas, $"{T(state, "vr.status.online", "Online:")} {state.OnlineFriendCount}", leftX, line2 - 4f, smallPaint, shadow);
            if (!string.IsNullOrEmpty(state.CustomInfo))
            {
                leftX += 5f;
                DrawText(canvas, state.CustomInfo, leftX, line2 - 4f, smallPaint, shadow);
            }
            using var clockPaint = Paint(14f, VrTextSecondary, VrFontStyle.Regular, SKTextAlign.Right);
            DrawText(canvas, state.CurrentTime, right, line2 - 4f, clockPaint, shadow);
        }

        private void DrawProgressPie(VrOverlayState state, SKCanvas canvas)
        {
            if (!state.LastLocation.ProgressPie || state.NowPlaying.Percentage == 0)
                return;
            var pct = Math.Max(15.0, Math.Min(100.0, state.NowPlaying.Percentage));
            using var pie = new SKPaint
            {
                Color = new SKColor(255, 255, 255, 128),
                IsAntialias = true,
                Style = SKPaintStyle.Fill
            };
            canvas.DrawArc(new SKRect(0, 0, 120, 120), -90f, (float)(360d * pct / 100d), true, pie);
        }

        private void DrawHudFeed(VrOverlayState state, SKCanvas canvas)
        {
            if (state.HudFeed.Count == 0)
                return;
            var y = 0f;
            foreach (var entry in state.HudFeed)
            {
                var spans = new List<Span>();
                AppendHudSpans(entry, spans);
                DrawHudLine(canvas, spans, y);
                y += 38f;
            }
        }

        private void DrawHudLine(SKCanvas canvas, List<Span> spans, float top)
        {
            DrawSpans(canvas, spans, 0f, HmdWidth, top, 38f, true, true);
        }

        private void DrawTimeoutHud(VrOverlayState state, SKCanvas canvas)
        {
            if (state.HudTimeout.Count == 0)
                return;
            using var itemPaint = Paint(40f, TimeoutRed, VrFontStyle.Regular, SKTextAlign.Right);
            const float bottomSpace = 150f;
            var itemHeight = 48f;
            var top = HmdHeight - bottomSpace - state.HudTimeout.Count * itemHeight;
            foreach (var item in state.HudTimeout)
            {
                var text = string.Format(CultureInfo.InvariantCulture, "({0}s) {1}", item["time"], item["displayName"].Str());
                DrawText(canvas, text, HmdWidth, top + itemHeight - 8f, itemPaint, true);
                top += itemHeight;
            }

            using var iconPaint = new SKPaint { Color = TimeoutRed, IsAntialias = true, Style = SKPaintStyle.Fill };
            canvas.Save();
            // The template's SVG is 300x150, positioned right:-160 bottom:0 inside the 1024x1024 HMD panel.
            canvas.Translate(HmdWidth - 300 + 160, HmdHeight - 150);
            canvas.DrawPath(_timeoutPath1, iconPaint);
            canvas.DrawPath(_timeoutPath2, iconPaint);
            canvas.Restore();
        }

        private void DrawNotifications(VrOverlayState state, SKCanvas canvas)
        {
            if (state.Notifications.Count == 0)
                return;
            const float boxWidth = HmdWidth * 0.75f;
            const float boxHeight = 84f;
            const float gap = 8f;
            var position = state.Notifications[0].Position ?? string.Empty;
            float x;
            if (position.EndsWith("Left", StringComparison.OrdinalIgnoreCase))
                x = 20f;
            else if (position.EndsWith("Right", StringComparison.OrdinalIgnoreCase))
                x = HmdWidth - boxWidth - 20f;
            else
                x = (HmdWidth - boxWidth) / 2f;

            var totalHeight = state.Notifications.Count * boxHeight + (state.Notifications.Count - 1) * gap;
            float y;
            if (position.StartsWith("bottom", StringComparison.OrdinalIgnoreCase))
                y = HmdHeight - gap - totalHeight;
            else if (position.StartsWith("center", StringComparison.OrdinalIgnoreCase))
                y = (HmdHeight - totalHeight) / 2f;
            else
                y = gap;

            var opacity = (byte)Math.Max(0, Math.Min(255, (int)Math.Round(state.NotificationOpacity * 2.55)));
            foreach (var notification in state.Notifications)
            {
                var isSunset = string.Equals(notification.Theme, "sunset", StringComparison.OrdinalIgnoreCase);
                var background = WithAlpha(isSunset ? SunsetAlertBackground : RelaxAlertBackground, opacity);
                var textColor = WithAlpha(isSunset ? SunsetAlertText : RelaxAlertText, opacity);
                var box = new SKRect(x, y, x + boxWidth, y + boxHeight);

                using (var fill = new SKPaint { Color = background, Style = SKPaintStyle.Fill, IsAntialias = true })
                    canvas.DrawRoundRect(box, 8f, 8f, fill);
                if (!isSunset)
                {
                    using var border = new SKPaint
                    {
                        Color = WithAlpha(RelaxAlertBorder, opacity),
                        Style = SKPaintStyle.Stroke,
                        StrokeWidth = 2f,
                        IsAntialias = true
                    };
                    canvas.DrawRoundRect(box, 8f, 8f, border);
                }

                var textLeft = x + 22f;
                var imageWidth = DrawNotificationImage(notification, canvas, x, y);
                if (imageWidth > 0)
                    textLeft = x + imageWidth + 12f;

                var textRight = x + boxWidth - 16f;
                canvas.Save();
                canvas.ClipRect(new SKRect(textLeft, y, textRight, y + boxHeight));
                var baseline = y + 16f + 24f;
                var cursor = textLeft;
                foreach (var span in notification.Spans)
                {
                    var style = span.Bold && span.Italic
                        ? VrFontStyle.BoldItalic
                        : span.Bold
                            ? VrFontStyle.Bold
                            : span.Italic
                                ? VrFontStyle.Italic
                                : VrFontStyle.Regular;
                    using var paint = Paint(30f, textColor, style);
                    DrawText(canvas, span.Text, cursor, baseline, paint, false);
                    cursor += paint.MeasureText(span.Text);
                }
                canvas.Restore();
                y += boxHeight + gap;
            }
        }

        private float DrawNotificationImage(VrNotification notification, SKCanvas canvas, float boxLeft, float boxTop)
        {
            if (string.IsNullOrEmpty(notification.Image))
                return 0f;
            try
            {
                var path = notification.Image;
                if (path.StartsWith("file:///", StringComparison.OrdinalIgnoreCase))
                    path = path.Substring("file:///".Length);
                if (!File.Exists(path))
                    return 0f;
                using var bitmap = SKBitmap.Decode(path);
                if (bitmap == null)
                    return 0f;
                var width = 84f * bitmap.Width / Math.Max(1, bitmap.Height);
                var rect = new SKRect(boxLeft, boxTop, boxLeft + width, boxTop + 84f);
                using var image = SKImage.FromBitmap(bitmap);
                using var paint = new SKPaint { IsAntialias = true };
                canvas.DrawImage(image, rect, new SKSamplingOptions(SKFilterMode.Linear), paint);
                return width;
            }
            catch (Exception)
            {
                return 0f;
            }
        }

        internal void AppendWristFeedSpans(JObject feed, bool minimal, List<Span> spans)
        {
            var type = feed["type"].Str();
            var nameColor = FeedNameColor(feed);
            Span NameSpan(string text) => new Span(text, nameColor, 18f, VrFontStyle.Bold);
            Span Text(string text) => new Span(text, VrTextSecondary);
            Span IconSpan(string icon, float rotation = 0f) =>
                new Span(string.Empty, VrTextSecondary)
                {
                    Icon = icon,
                    IconRotation = rotation,
                    IconPixels = IconSize,
                    MarginRight = IconMargin
                };
            Span DotSpan(string status) =>
                new Span(string.Empty, VrTextSecondary)
                {
                    StatusDot = status,
                    MarginRight = StatusDotMargin
                };

            var displayName = feed["displayName"].Str();
            var senderUsername = feed["senderUsername"].Str();
            var message = feed["message"].Str();
            var feedLocation = feed["location"].Str();
            var worldName = feed["worldName"].Str();
            var groupName = feed["groupName"].Str();
            var instanceDisplayName = feed["instanceDisplayName"].Str();
            var details = feed["details"] as JObject;
            void Location() => AddLocationSpans(
                spans,
                feedLocation,
                worldName,
                groupName,
                instanceDisplayName,
                VrTextSecondary,
                18f,
                VrFontStyle.Regular);
            void DetailsLocation() => AddLocationSpans(
                spans,
                details?["worldId"].Str(),
                details?["worldName"].Str(),
                string.Empty,
                instanceDisplayName,
                VrTextSecondary,
                18f,
                VrFontStyle.Regular);

            switch (type)
            {
                case "GPS":
                    spans.Add(NameSpan(displayName));
                    if (minimal)
                    {
                        if (feed["isTraveling"].Bool())
                            spans.Add(IconSpan("Loader2"));
                        spans.Add(Text(" "));
                        Location();
                    }
                    else
                    {
                        spans.Add(Text(feed["isTraveling"].Bool() ? " is traveling to " : " is in "));
                        Location();
                    }
                    break;
                case "Offline":
                    spans.Add(NameSpan(displayName));
                    if (minimal)
                        spans.Add(IconSpan("X"));
                    else
                        spans.Add(Text(" has logged out"));
                    break;
                case "Online":
                    spans.Add(NameSpan(displayName));
                    if (minimal)
                    {
                        spans.Add(IconSpan("Check"));
                        if (!string.IsNullOrEmpty(worldName))
                        {
                            spans.Add(Text(" "));
                            Location();
                        }
                    }
                    else
                    {
                        spans.Add(Text(" has logged in"));
                        if (!string.IsNullOrEmpty(worldName))
                        {
                            spans.Add(Text(" to "));
                            Location();
                        }
                    }
                    break;
                case "Status":
                    {
                        spans.Add(NameSpan(displayName));
                        var desc = feed["statusDescription"].Str();
                        var previousDesc = feed["previousStatusDescription"].Str();
                        if (!minimal)
                            spans.Add(Text(" "));
                        if (desc == previousDesc)
                        {
                            spans.Add(DotSpan(feed["previousStatus"].Str()));
                            spans.Add(new Span(string.Empty, VrTextSecondary) { ArrowRight = true });
                            spans.Add(DotSpan(feed["status"].Str()));
                        }
                        else
                        {
                            spans.Add(DotSpan(feed["status"].Str()));
                            if (!string.IsNullOrEmpty(desc))
                                spans.Add(Text(" " + desc));
                        }
                        break;
                    }
                case "OnPlayerJoined":
                    if (minimal)
                    {
                        spans.Add(IconSpan("Play"));
                        spans.Add(NameSpan(displayName));
                    }
                    else
                    {
                        spans.Add(NameSpan(displayName));
                        spans.Add(Text(" has joined"));
                    }
                    break;
                case "OnPlayerLeft":
                    if (minimal)
                    {
                        spans.Add(IconSpan("Play", 180f));
                        spans.Add(NameSpan(displayName));
                    }
                    else
                    {
                        spans.Add(NameSpan(displayName));
                        spans.Add(Text(" has left"));
                    }
                    break;
                case "OnPlayerJoining":
                    if (minimal)
                    {
                        spans.Add(IconSpan("Play"));
                        spans.Add(IconSpan("Loader2"));
                        spans.Add(NameSpan(displayName));
                    }
                    else
                    {
                        spans.Add(NameSpan(displayName));
                        spans.Add(Text(" is joining"));
                    }
                    break;
                case "Location":
                    Location();
                    break;
                case "VideoPlay":
                    {
                        var video = feed["videoName"].Str();
                        if (string.IsNullOrEmpty(video))
                            video = feed["videoUrl"].Str();
                        if (minimal)
                        {
                            spans.Add(IconSpan("TvMinimalPlay"));
                            if (!string.IsNullOrEmpty(displayName))
                            {
                                spans.Add(NameSpan(displayName));
                                spans.Add(Text(" "));
                            }
                            spans.Add(Text(video));
                        }
                        else
                        {
                            spans.Add(NameSpan(displayName));
                            spans.Add(Text(" changed video to "));
                            spans.Add(Text(video));
                        }
                        break;
                    }
                case "invite":
                    if (minimal)
                    {
                        spans.Add(IconSpan("Send"));
                        spans.Add(NameSpan(senderUsername));
                        spans.Add(Text(" "));
                        DetailsLocation();
                        var inviteMessage = details?["inviteMessage"].Str();
                        if (!string.IsNullOrEmpty(inviteMessage))
                            spans.Add(Text(" " + inviteMessage));
                    }
                    else
                    {
                        spans.Add(NameSpan(senderUsername));
                        spans.Add(Text(" has invited you to "));
                        DetailsLocation();
                        spans.Add(Text(details?["inviteMessage"].Str()));
                    }
                    break;
                case "requestInvite":
                    if (minimal)
                    {
                        spans.Add(IconSpan("Send"));
                        spans.Add(NameSpan(senderUsername));
                        spans.Add(Text(" " + details?["requestMessage"].Str()));
                    }
                    else
                    {
                        spans.Add(NameSpan(senderUsername));
                        spans.Add(Text(" has requested an invite "));
                        spans.Add(Text(details?["requestMessage"].Str()));
                    }
                    break;
                case "inviteResponse":
                    if (minimal)
                    {
                        spans.Add(IconSpan("Send"));
                        spans.Add(NameSpan(senderUsername));
                        spans.Add(Text(" " + details?["responseMessage"].Str()));
                    }
                    else
                    {
                        spans.Add(NameSpan(senderUsername));
                        spans.Add(Text(" has responded to your invite "));
                        spans.Add(Text(details?["responseMessage"].Str()));
                    }
                    break;
                case "requestInviteResponse":
                    if (minimal)
                    {
                        spans.Add(IconSpan("Send"));
                        spans.Add(NameSpan(senderUsername));
                        spans.Add(Text(" " + details?["responseMessage"].Str()));
                    }
                    else
                    {
                        spans.Add(NameSpan(senderUsername));
                        spans.Add(Text(" has responded to your invite request "));
                        spans.Add(Text(details?["responseMessage"].Str()));
                    }
                    break;
                case "friendRequest":
                    if (minimal)
                    {
                        spans.Add(IconSpan("HeartPlus"));
                        spans.Add(NameSpan(senderUsername));
                    }
                    else
                    {
                        spans.Add(NameSpan(senderUsername));
                        spans.Add(Text(" has sent you a friend request"));
                    }
                    break;
                case "Friend":
                    if (minimal)
                    {
                        spans.Add(IconSpan("Heart"));
                        spans.Add(NameSpan(displayName));
                    }
                    else
                    {
                        spans.Add(NameSpan(displayName));
                        spans.Add(Text(" is now your friend"));
                    }
                    break;
                case "Unfriend":
                    if (minimal)
                    {
                        spans.Add(IconSpan("ThumbsDown"));
                        spans.Add(NameSpan(displayName));
                    }
                    else
                    {
                        spans.Add(NameSpan(displayName));
                        spans.Add(Text(" is no longer your friend"));
                    }
                    break;
                case "DisplayName":
                    if (minimal)
                    {
                        spans.Add(IconSpan("Pencil"));
                        spans.Add(NameSpan(feed["previousDisplayName"].Str()));
                        spans.Add(IconSpan("ArrowRight"));
                        spans.Add(NameSpan(displayName));
                    }
                    else
                    {
                        spans.Add(NameSpan(feed["previousDisplayName"].Str()));
                        spans.Add(Text(" changed their name to "));
                        spans.Add(NameSpan(displayName));
                    }
                    break;
                case "Bio":
                    if (minimal)
                    {
                        spans.Add(IconSpan("NotebookPen"));
                        spans.Add(NameSpan(displayName));
                    }
                    else
                    {
                        spans.Add(NameSpan(displayName));
                        spans.Add(Text(" updated their bio"));
                    }
                    break;
                case "TrustLevel":
                    if (minimal)
                    {
                        spans.Add(IconSpan("GraduationCap"));
                        spans.Add(NameSpan(displayName));
                        spans.Add(Text(" " + feed["previousTrustLevel"].Str()));
                        spans.Add(IconSpan("ArrowRight"));
                        spans.Add(Text(" " + feed["trustLevel"].Str()));
                    }
                    else
                    {
                        spans.Add(NameSpan(displayName));
                        spans.Add(Text(" trust level is now "));
                        spans.Add(Text(feed["trustLevel"].Str()));
                    }
                    break;
                case "boop":
                    if (minimal)
                        spans.Add(IconSpan("HeartHandshake"));
                    spans.Add(NameSpan(senderUsername));
                    spans.Add(Text(string.IsNullOrEmpty(message) ? message : " " + message));
                    break;
                case "groupChange":
                    if (minimal)
                        spans.Add(IconSpan("Tag"));
                    spans.Add(NameSpan(senderUsername));
                    spans.Add(Text(string.IsNullOrEmpty(message) ? message : " " + message));
                    break;
                case "group.announcement":
                    if (minimal)
                        spans.Add(IconSpan("Megaphone"));
                    spans.Add(NameSpan(message));
                    break;
                case "group.event.created":
                    spans.Add(IconSpan("CalendarPlus"));
                    spans.Add(NameSpan(message));
                    break;
                case "group.event.starting":
                    spans.Add(IconSpan(minimal ? "CalendarCheck" : "Clock"));
                    spans.Add(NameSpan(message));
                    break;
                case "group.informative":
                    if (minimal)
                        spans.Add(IconSpan("Megaphone"));
                    spans.Add(NameSpan(message));
                    break;
                case "group.invite":
                case "group.joinRequest":
                case "group.transfer":
                    if (minimal)
                        spans.Add(IconSpan("Tag"));
                    spans.Add(NameSpan(message));
                    break;
                case "group.queueReady":
                    if (minimal)
                        spans.Add(IconSpan("Send"));
                    spans.Add(NameSpan(message));
                    break;
                case "instance.closed":
                    if (minimal)
                        spans.Add(IconSpan("XCircle"));
                    spans.Add(NameSpan(message));
                    break;
                case "PortalSpawn":
                    if (!string.IsNullOrEmpty(displayName))
                    {
                        if (minimal)
                        {
                            spans.Add(IconSpan("Music"));
                            spans.Add(NameSpan(displayName));
                            spans.Add(Text(" "));
                            AddLocationSpans(
                                spans,
                                feed["instanceId"].Str(),
                                worldName,
                                groupName,
                                string.Empty,
                                VrTextSecondary,
                                18f,
                                VrFontStyle.Regular);
                        }
                        else
                        {
                            spans.Add(NameSpan(displayName));
                            spans.Add(Text(" has spawned a portal to "));
                            AddLocationSpans(
                                spans,
                                feed["instanceId"].Str(),
                                worldName,
                                groupName,
                                string.Empty,
                                VrTextSecondary,
                                18f,
                                VrFontStyle.Regular);
                        }
                    }
                    else
                    {
                        if (minimal)
                        {
                            spans.Add(IconSpan("Music"));
                            spans.Add(Text(" User has spawned a portal"));
                        }
                        else
                        {
                            spans.Add(Text(" User has spawned a portal "));
                        }
                    }
                    break;
                case "AvatarChange":
                    {
                        var avatarName = feed["name"].Str();
                        var releaseStatus = feed["releaseStatus"].Str();
                        var description = feed["description"].Str();
                        if (minimal)
                        {
                            spans.Add(IconSpan("Footprints"));
                            spans.Add(NameSpan(displayName));
                            if (releaseStatus == "public")
                                spans.Add(DotSpan("active"));
                            else if (releaseStatus == "private")
                                spans.Add(DotSpan("ask me"));
                            spans.Add(Text(" " + avatarName));
                        }
                        else
                        {
                            spans.Add(NameSpan(displayName));
                            spans.Add(Text(" changed into avatar "));
                            spans.Add(DotSpan(releaseStatus == "public" ? "active" : "ask me"));
                            spans.Add(Text(" " + avatarName));
                        }
                        if (!string.IsNullOrEmpty(description) && description != avatarName)
                        {
                            spans.Add(Text(" - "));
                            spans.Add(Text(description));
                        }
                        break;
                    }
                case "ChatBoxMessage":
                    if (minimal)
                    {
                        spans.Add(IconSpan("MessageSquare"));
                        spans.Add(NameSpan(displayName));
                        spans.Add(Text(" " + feed["text"].Str()));
                    }
                    else
                    {
                        spans.Add(NameSpan(displayName));
                        spans.Add(Text(" said "));
                        spans.Add(Text(feed["text"].Str()));
                    }
                    break;
                case "Event":
                    if (minimal)
                    {
                        spans.Add(IconSpan("AlertTriangle"));
                        spans.Add(NameSpan(feed["data"].Str()));
                    }
                    else
                    {
                        spans.Add(Text("Event: "));
                        spans.Add(NameSpan(feed["data"].Str()));
                    }
                    break;
                case "External":
                    if (minimal)
                    {
                        spans.Add(IconSpan("Info"));
                        spans.Add(NameSpan(displayName));
                        spans.Add(NameSpan(message));
                    }
                    else
                    {
                        spans.Add(Text("External: "));
                        spans.Add(NameSpan(displayName));
                        spans.Add(NameSpan(message));
                    }
                    break;
                case "BlockedOnPlayerJoined":
                    if (minimal)
                    {
                        spans.Add(IconSpan("Play"));
                        spans.Add(IconSpan("Ban"));
                        spans.Add(NameSpan(displayName));
                    }
                    else
                    {
                        spans.Add(Text("Blocked user "));
                        spans.Add(NameSpan(displayName));
                        spans.Add(Text(" has joined"));
                    }
                    break;
                case "BlockedOnPlayerLeft":
                    if (minimal)
                    {
                        spans.Add(IconSpan("Play", 180f));
                        spans.Add(IconSpan("Ban"));
                        spans.Add(NameSpan(displayName));
                    }
                    else
                    {
                        spans.Add(Text("Blocked user "));
                        spans.Add(NameSpan(displayName));
                        spans.Add(Text(" has left"));
                    }
                    break;
                case "MutedOnPlayerJoined":
                    if (minimal)
                    {
                        spans.Add(IconSpan("Play"));
                        spans.Add(IconSpan("VolumeX"));
                        spans.Add(NameSpan(displayName));
                    }
                    else
                    {
                        spans.Add(Text("Muted user "));
                        spans.Add(NameSpan(displayName));
                        spans.Add(Text(" has joined"));
                    }
                    break;
                case "MutedOnPlayerLeft":
                    if (minimal)
                    {
                        spans.Add(IconSpan("Play", 180f));
                        spans.Add(IconSpan("VolumeX"));
                        spans.Add(NameSpan(displayName));
                    }
                    else
                    {
                        spans.Add(Text("Muted user "));
                        spans.Add(NameSpan(displayName));
                        spans.Add(Text(" has left"));
                    }
                    break;
                case "Blocked":
                    if (minimal)
                    {
                        spans.Add(IconSpan("Ban"));
                        spans.Add(NameSpan(displayName));
                    }
                    else
                    {
                        spans.Add(NameSpan(displayName));
                        spans.Add(Text(" has blocked you"));
                    }
                    break;
                case "Unblocked":
                    if (minimal)
                    {
                        spans.Add(IconSpan("Circle"));
                        spans.Add(NameSpan(displayName));
                    }
                    else
                    {
                        spans.Add(NameSpan(displayName));
                        spans.Add(Text(" has unblocked you"));
                    }
                    break;
                case "Muted":
                    if (minimal)
                    {
                        spans.Add(IconSpan("VolumeX"));
                        spans.Add(NameSpan(displayName));
                    }
                    else
                    {
                        spans.Add(NameSpan(displayName));
                        spans.Add(Text(" has muted you"));
                    }
                    break;
                case "Unmuted":
                    if (minimal)
                    {
                        spans.Add(IconSpan("Volume2"));
                        spans.Add(NameSpan(displayName));
                    }
                    else
                    {
                        spans.Add(NameSpan(displayName));
                        spans.Add(Text(" has unmuted you"));
                    }
                    break;
                default:
                    if (!string.IsNullOrEmpty(displayName))
                        spans.Add(NameSpan(displayName));
                    var fallback = feed["text"].Str();
                    if (!string.IsNullOrEmpty(fallback))
                        spans.Add(Text(fallback));
                    break;
            }
        }

        private void AddLocationSpans(
            List<Span> spans,
            string location,
            string hint,
            string groupName,
            string instanceDisplayName,
            SKColor color,
            float size,
            VrFontStyle style)
        {
            location = location ?? string.Empty;
            var parsed = VrParsedLocation.Parse(location);
            if (location.Length > 0 &&
                parsed.InstanceId.Length > 0 &&
                !parsed.IsOffline &&
                !parsed.IsPrivate)
            {
                var region = string.IsNullOrEmpty(parsed.Region) ? "us" : parsed.Region;
                if (_assets.HasRegionFlag(region))
                    spans.Add(new Span(string.Empty, color, size, style) { FlagRegion = region });
            }
            spans.Add(new Span(VrParsedLocation.VrLocationText(location, hint, groupName, instanceDisplayName), color, size, style));
            if (parsed.Strict)
                spans.Add(new Span(string.Empty, color, size, style) { LockIcon = true });
        }

        internal void AppendHudSpans(VrHudFeedEntry entry, List<Span> list)
        {
            var data = entry.Data;
            var type = data["type"].Str();
            var colour = TryParseColor(data["colour"]?.Str());
            var nameColor = colour ?? VrTextName;
            void Add(string text, SKColor color, VrFontStyle style = VrFontStyle.Regular, float marginLeft = 0f)
            {
                if (!string.IsNullOrEmpty(text))
                    list.Add(new Span(text, color, 32f, style) { MarginLeft = marginLeft });
            }
            void AddIcon(string icon, SKColor color, float pixels, float marginLeft)
            {
                list.Add(new Span(string.Empty, color, 32f)
                {
                    Icon = icon,
                    IconPixels = pixels,
                    MarginLeft = marginLeft
                });
            }
            void AddDot(string status, float marginLeft)
            {
                list.Add(new Span(string.Empty, VrTextSecondary, 32f)
                {
                    StatusDot = status,
                    StatusDotPixels = 20f,
                    MarginLeft = marginLeft
                });
            }

            if (data["isMaster"].Bool())
                Add("\U0001F451", SKColors.White);
            if (data["isModerator"].Bool())
                Add("\u2694\uFE0F", SKColors.White);
            Add(data["displayName"].Str(), nameColor, VrFontStyle.Bold);
            var secondary = VrTextSecondary;
            switch (type)
            {
                case "ChangeAvatar":
                    {
                        Add("ChangeAvatar", secondary, marginLeft: 10f);
                        if (!data["inCache"].Bool())
                            AddIcon("Loader2", VrTextMuted, 16f, 10f);
                        var avatar = data["avatar"] as JObject;
                        if (avatar != null)
                        {
                            Add(avatar["name"].Str(), VrText, marginLeft: 10f);
                            var releaseStatus = avatar["releaseStatus"].Str();
                            if (releaseStatus == "public")
                                Add("(Public)", StatusOnline, marginLeft: 10f);
                            else if (releaseStatus == "private")
                                Add("(Private)", StatusAskMe, marginLeft: 10f);
                        }
                        break;
                    }
                case "ChangeStatus":
                    {
                        Add("ChangeStatus", secondary, marginLeft: 10f);
                        var previousStatus = data["previousStatus"].Str();
                        var status = data["status"].Str();
                        if (status != previousStatus)
                        {
                            AddDot(previousStatus, 10f);
                            list.Add(new Span(string.Empty, VrTextSecondary, 32f)
                            {
                                Icon = "ArrowRight",
                                IconPixels = 16f,
                                MarginLeft = 4f,
                                MarginRight = 4f
                            });
                            AddDot(status, 0f);
                        }
                        var desc = data["statusDescription"].Str();
                        if (desc != data["previousStatusDescription"].Str())
                            Add(desc, VrText, marginLeft: 10f);
                        break;
                    }
                case "ChangeGroup":
                    Add("ChangeGroup", secondary, marginLeft: 10f);
                    Add(data["groupName"].Str(), VrText, marginLeft: 10f);
                    break;
                case "ChatBoxMessage":
                    Add("ChatBox", secondary, marginLeft: 10f);
                    Add(data["text"].Str(), VrText, marginLeft: 10f);
                    break;
                case "PortalSpawn":
                    Add("PortalSpawn", secondary, marginLeft: 10f);
                    Add(
                        VrParsedLocation.VrLocationText(data["location"].Str(), data["worldName"].Str(), data["groupName"].Str()),
                        VrText,
                        marginLeft: 10f);
                    break;
                case "OnPlayerJoined":
                    {
                        Add("has joined", secondary, marginLeft: 10f);
                        var platform = data["platform"].Str();
                        if (platform == "Desktop" || platform == "VR")
                            Add(platform, StatusJoinMe, marginLeft: 10f);
                        else if (platform == "Quest")
                            Add("Android", PlatformQuest, marginLeft: 10f);
                        else if (platform == "iOS")
                            Add("iOS", PlatformIos, marginLeft: 10f);
                        if (!data["inCache"].Bool())
                            AddIcon("Download", VrTextMuted, 16f, 10f);
                        var avatar = data["avatar"] as JObject;
                        if (avatar != null)
                            Add(avatar["name"].Str(), VrText, marginLeft: 10f);
                        break;
                    }
                case "SpawnEmoji":
                    Add("SpawnEmoji", secondary, marginLeft: 10f);
                    Add(data["text"].Str(), VrText, marginLeft: 10f);
                    break;
                default:
                    {
                        var text = data["text"].Str();
                        var textColor = data["color"].Str() == "yellow" ? SKColors.Yellow : secondary;
                        Add(text, textColor, marginLeft: 10f);
                        break;
                    }
            }
            if (entry.Combo > 1)
                Add($"x{entry.Combo}", VrTextMuted, marginLeft: 10f);
        }

        private static SKColor FeedNameColor(JObject feed)
        {
            var tagColour = TryParseColor(feed["tagColour"]?.Str());
            if (tagColour.HasValue)
                return tagColour.Value;
            if (feed["isFavorite"].Bool())
                return VrTextFavorite;
            if (feed["isFriend"].Bool())
                return VrTextFriend;
            return VrTextName;
        }

        private static string FormatTime(long epochMs, string cultureName, bool hour12)
        {
            try
            {
                CultureInfo culture;
                try
                {
                    culture = CultureInfo.GetCultureInfo(string.IsNullOrWhiteSpace(cultureName) ? "en-gb" : cultureName);
                }
                catch (CultureNotFoundException)
                {
                    culture = CultureInfo.InvariantCulture;
                }
                var dt = DateTimeOffset.FromUnixTimeMilliseconds(epochMs).ToLocalTime();
                var separator = culture.DateTimeFormat.TimeSeparator;
                var timePattern = hour12
                    ? $"hh'{separator.Replace("'", "''")}'mm tt"
                    : $"HH'{separator.Replace("'", "''")}'mm";
                var text = dt.ToString(timePattern, culture);
                return text.Replace(" AM", string.Empty).Replace(" PM", string.Empty).Replace(" am", string.Empty).Replace(" pm", string.Empty);
            }
            catch (Exception)
            {
                return string.Empty;
            }
        }

        /// <summary>
        /// Approximates the CSS filter chain on the device icons (<c>saturate() brightness() hue-rotate()</c>) as one
        /// Skia colour matrix.
        /// </summary>
        private static float[] BuildTrackerFilterMatrix(float saturation, float brightness, float hueDegrees)
        {
            var s = saturation;
            var lr = 0.213f;
            var lg = 0.715f;
            var lb = 0.072f;
            var sat = new[]
            {
                lr * (1f - s) + s, lg * (1f - s), lb * (1f - s), 0f,
                lr * (1f - s), lg * (1f - s) + s, lb * (1f - s), 0f,
                lr * (1f - s), lg * (1f - s), lb * (1f - s) + s, 0f,
                0f, 0f, 0f, 1f
            };
            var bright = new[]
            {
                brightness, 0f, 0f, 0f,
                0f, brightness, 0f, 0f,
                0f, 0f, brightness, 0f,
                0f, 0f, 0f, 1f
            };
            var radians = hueDegrees * (float)Math.PI / 180f;
            var c = (float)Math.Cos(radians);
            var h = (float)Math.Sin(radians);
            var hue = new[]
            {
                lr + c * (1f - lr) - h * lr, lg - c * lg - h * lg, lb - c * lb + h * (1f - lb), 0f,
                lr - c * lr + h * 0.143f, lg + c * (1f - lg) + h * 0.140f, lb - c * lb - h * 0.283f, 0f,
                lr - c * lr - h * (1f - lr), lg - c * lg + h * lg, lb + c * (1f - lb) + h * lb, 0f,
                0f, 0f, 0f, 1f
            };
            var combined = Multiply4x4(hue, Multiply4x4(bright, sat));
            var matrix = new float[20];
            for (var row = 0; row < 4; row++)
            {
                for (var col = 0; col < 4; col++)
                    matrix[row * 5 + col] = combined[row * 4 + col];
            }
            return matrix;
        }

        private static float[] Multiply4x4(float[] a, float[] b)
        {
            var result = new float[16];
            for (var row = 0; row < 4; row++)
            {
                for (var col = 0; col < 4; col++)
                {
                    var sum = 0f;
                    for (var k = 0; k < 4; k++)
                        sum += a[row * 4 + k] * b[k * 4 + col];
                    result[row * 4 + col] = sum;
                }
            }
            return result;
        }

        private static SKColor? TryParseColor(string value)
        {
            if (string.IsNullOrWhiteSpace(value))
                return null;
            value = value.Trim();
            if (value.Equals("yellow", StringComparison.OrdinalIgnoreCase))
                return SKColors.Yellow;
            if (value.StartsWith("#", StringComparison.Ordinal))
            {
                var hex = value.Substring(1);
                if (hex.Length == 3)
                    hex = string.Concat(hex.Select(c => $"{c}{c}"));
                if (hex.Length == 6 && byte.TryParse(hex.Substring(0, 2), NumberStyles.HexNumber, CultureInfo.InvariantCulture, out var r) &&
                    byte.TryParse(hex.Substring(2, 2), NumberStyles.HexNumber, CultureInfo.InvariantCulture, out var g) &&
                    byte.TryParse(hex.Substring(4, 2), NumberStyles.HexNumber, CultureInfo.InvariantCulture, out var b))
                    return new SKColor(r, g, b);
            }
            if (value.StartsWith("rgb(", StringComparison.OrdinalIgnoreCase) && value.EndsWith(")", StringComparison.Ordinal))
            {
                var parts = value.Substring(4, value.Length - 5).Split(',');
                if (parts.Length >= 3 &&
                    byte.TryParse(parts[0].Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var r) &&
                    byte.TryParse(parts[1].Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var g) &&
                    byte.TryParse(parts[2].Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var b))
                    return new SKColor(r, g, b);
            }
            return null;
        }

        private static SKColor WithAlpha(SKColor color, byte alpha) => new SKColor(color.Red, color.Green, color.Blue, alpha);

        private static string T(VrOverlayState state, string key, string fallback)
        {
            var translated = state.Translate?.Invoke(key);
            return string.IsNullOrEmpty(translated) ? fallback : translated;
        }

        private TextRun Paint(float size, SKColor color, VrFontStyle style, SKTextAlign align = SKTextAlign.Left)
        {
            var typeface = style switch
            {
                VrFontStyle.Bold => _bold,
                VrFontStyle.Italic => _italic,
                VrFontStyle.BoldItalic => _boldItalic,
                _ => _regular
            };
            return new TextRun(typeface, size, color, align);
        }

        private static float CenteredBaseline(TextRun run, float top, float height)
        {
            var metrics = run.Font.Metrics;
            var textHeight = metrics.Descent - metrics.Ascent;
            return top + (height - textHeight) / 2f - metrics.Ascent;
        }

        private static float DrawText(SKCanvas canvas, string text, float x, float baseline, TextRun run, bool shadow)
        {
            if (string.IsNullOrEmpty(text))
                return 0f;
            var width = run.MeasureText(text);
            if (shadow)
            {
                var original = run.Paint.Color;
                run.Paint.Color = new SKColor(0, 0, 0, 180);
                canvas.DrawText(text, x + 0.6f, baseline + 0.6f, run.Align, run.Font, run.Paint);
                canvas.DrawText(text, x - 0.6f, baseline - 0.6f, run.Align, run.Font, run.Paint);
                canvas.DrawText(text, x + 0.6f, baseline - 0.6f, run.Align, run.Font, run.Paint);
                canvas.DrawText(text, x - 0.6f, baseline + 0.6f, run.Align, run.Font, run.Paint);
                run.Paint.Color = original;
            }
            canvas.DrawText(text, x, baseline, run.Align, run.Font, run.Paint);
            return width;
        }
    }
}
