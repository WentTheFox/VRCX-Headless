using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace VRCX.VrOverlay
{
    /// <summary>
    /// The VR overlay config payload sent by <c>src/stores/vr.js</c>'s <c>updateVRConfigVars</c>.
    /// </summary>
    public sealed class VrOverlayConfig
    {
        public bool OverlayNotifications;
        public bool HideDevicesFromFeed;
        public bool VrOverlayCpuUsage;
        public bool MinimalFeed;
        public string NotificationPosition = string.Empty;
        public int NotificationTimeout;
        public int PhotonOverlayMessageTimeout;
        public string NotificationTheme = "relax";
        public bool BackgroundEnabled;
        public bool DtHour12;
        public bool PcUptimeOnFeed;
        public string AppLanguage = "en";
        public int NotificationOpacity = 100;
        public bool IsWristDisabled;

        internal static VrOverlayConfig FromJson(JObject json)
        {
            var config = new VrOverlayConfig();
            if (json == null)
                return config;
            config.OverlayNotifications = json["overlayNotifications"].Bool();
            config.HideDevicesFromFeed = json["hideDevicesFromFeed"].Bool();
            config.VrOverlayCpuUsage = json["vrOverlayCpuUsage"].Bool();
            config.MinimalFeed = json["minimalFeed"].Bool();
            config.NotificationPosition = json["notificationPosition"].Str();
            config.NotificationTimeout = json["notificationTimeout"].Int();
            config.PhotonOverlayMessageTimeout = json["photonOverlayMessageTimeout"].Int();
            config.NotificationTheme = json["notificationTheme"].Str("relax");
            config.BackgroundEnabled = json["backgroundEnabled"].Bool();
            config.DtHour12 = json["dtHour12"].Bool();
            config.PcUptimeOnFeed = json["pcUptimeOnFeed"].Bool();
            config.AppLanguage = json["appLanguage"].Str("en");
            config.NotificationOpacity = json["notificationOpacity"].Int(100);
            config.IsWristDisabled = json["isWristDisabled"].Bool();
            return config;
        }
    }

    public sealed class VrLastLocation
    {
        public long Date;
        public string Location = string.Empty;
        public string Name = string.Empty;
        public JArray PlayerList = new JArray();
        public JArray FriendList = new JArray();
        public bool ProgressPie;
        public long OnlineFor;

        internal static VrLastLocation FromJson(JObject json)
        {
            var value = new VrLastLocation();
            if (json == null)
                return value;
            value.Date = json["date"].Long();
            value.Location = json["location"].Str();
            value.Name = json["name"].Str();
            value.PlayerList = json["playerList"] as JArray ?? new JArray();
            value.FriendList = json["friendList"] as JArray ?? new JArray();
            value.ProgressPie = json["progressPie"].Bool();
            value.OnlineFor = json["onlineFor"].Long();
            return value;
        }
    }

    public sealed class VrNowPlaying
    {
        public string Url = string.Empty;
        public string Name = string.Empty;
        public double Length;
        public double StartTime;
        public double Elapsed;
        public double Percentage;
        public string RemainingText = string.Empty;
        public bool Playing;

        internal static VrNowPlaying FromJson(JObject json)
        {
            var value = new VrNowPlaying();
            if (json == null)
                return value;
            value.Url = json["url"].Str();
            value.Name = json["name"].Str();
            value.Length = json["length"].Dbl();
            value.StartTime = json["startTime"].Dbl();
            value.Elapsed = json["elapsed"].Dbl();
            value.Percentage = json["percentage"].Dbl();
            value.RemainingText = json["remainingText"].Str();
            value.Playing = json["playing"].Bool();
            return value;
        }
    }

    public sealed class VrHudFeedEntry
    {
        public JObject Data;
        public long Time;
        public int Combo;
    }

    public sealed class VrTextSpan
    {
        public string Text = string.Empty;
        public bool Bold;
        public bool Italic;

        public VrTextSpan(string text, bool bold = false, bool italic = false)
        {
            Text = text;
            Bold = bold;
            Italic = italic;
        }
    }

    public sealed class VrNotification
    {
        public JObject Noty;
        public string Message = string.Empty;
        public string Image = string.Empty;
        public long CreatedAtMs;
        public long TimeoutMs;
        /// <summary>When the notification entered Noty's visible layout, or -1 while it waits in the queue.</summary>
        public long ShownAtMs = -1;
        /// <summary>When the close animation started, or -1 while the notification is open or queued.</summary>
        public long ClosingAtMs = -1;
        public string Theme = "relax";
        public string Position = string.Empty;
        public List<VrTextSpan> Spans = new List<VrTextSpan>();

        public bool IsQueued => ShownAtMs < 0;
        public bool IsClosing => ClosingAtMs >= 0;
    }

    /// <summary>
    /// Parsed form of the locations the overlay displays (the subset of
    /// <c>src/shared/utils/locationParser.js</c>'s <c>parseLocation</c> the overlay uses).
    /// </summary>
    public sealed class VrParsedLocation
    {
        public bool IsOffline;
        public bool IsPrivate;
        public bool IsTraveling;
        public string WorldId = string.Empty;
        public string InstanceId = string.Empty;
        public string InstanceName = string.Empty;
        public string AccessType = string.Empty;
        public string AccessTypeName = string.Empty;
        public string Region = string.Empty;
        public bool Strict;

        public static VrParsedLocation Parse(string tag)
        {
            var ctx = new VrParsedLocation();
            var value = tag ?? string.Empty;
            if (value == "offline" || value == "offline:offline")
            {
                ctx.IsOffline = true;
            }
            else if (value == "private" || value == "private:private")
            {
                ctx.IsPrivate = true;
            }
            else if (value == "traveling" || value == "traveling:traveling")
            {
                ctx.IsTraveling = true;
            }
            else if (value.Length > 0 && !value.StartsWith("local", StringComparison.Ordinal))
            {
                var shortNameIndex = value.IndexOf("&shortName=", StringComparison.Ordinal);
                if (shortNameIndex >= 0)
                    value = value.Substring(0, shortNameIndex);
                var sep = value.IndexOf(':');
                if (sep >= 0)
                {
                    ctx.WorldId = value.Substring(0, sep);
                    ctx.InstanceId = value.Substring(sep + 1);
                    string hiddenId = null;
                    string privateId = null;
                    string friendsId = null;
                    string groupId = null;
                    string groupAccessType = null;
                    var canRequestInvite = false;
                    var parts = ctx.InstanceId.Split('~');
                    for (var i = 0; i < parts.Length; i++)
                    {
                        var part = parts[i];
                        if (i == 0)
                        {
                            ctx.InstanceName = part;
                            continue;
                        }
                        var open = part.IndexOf('(');
                        var close = open >= 0 ? part.LastIndexOf(')') : -1;
                        var key = close >= 0 ? part.Substring(0, open) : part;
                        var val = open >= 0 && open < close ? part.Substring(open + 1, close - open - 1) : string.Empty;
                        switch (key)
                        {
                            case "hidden":
                                hiddenId = val;
                                break;
                            case "private":
                                privateId = val;
                                break;
                            case "friends":
                                friendsId = val;
                                break;
                            case "canRequestInvite":
                                canRequestInvite = true;
                                break;
                            case "region":
                                ctx.Region = val;
                                break;
                            case "group":
                                groupId = val;
                                break;
                            case "groupAccessType":
                                groupAccessType = val;
                                break;
                            case "strict":
                                ctx.Strict = true;
                                break;
                        }
                    }

                    ctx.AccessType = "public";
                    if (privateId != null)
                        ctx.AccessType = canRequestInvite ? "invite+" : "invite";
                    else if (friendsId != null)
                        ctx.AccessType = "friends";
                    else if (hiddenId != null)
                        ctx.AccessType = "friends+";
                    else if (groupId != null)
                        ctx.AccessType = "group";
                    ctx.AccessTypeName = ctx.AccessType;
                    if (groupAccessType == "public")
                        ctx.AccessTypeName = "groupPublic";
                    else if (groupAccessType == "plus")
                        ctx.AccessTypeName = "groupPlus";
                }
                else
                {
                    ctx.WorldId = value;
                }
            }
            return ctx;
        }

        public static string DisplayLocation(string location, string worldName, string groupName = "")
        {
            var text = worldName ?? string.Empty;
            var parsed = Parse(location);
            if (parsed.IsOffline)
                text = "Offline";
            else if (parsed.IsPrivate)
                text = "Private";
            else if (parsed.IsTraveling)
                text = "Traveling";
            else if (parsed.WorldId.Length > 0)
            {
                if (!string.IsNullOrEmpty(groupName))
                    text = $"{worldName} {parsed.AccessTypeName}({groupName})";
                else if (parsed.InstanceId.Length > 0)
                    text = $"{worldName} {parsed.AccessTypeName}";
            }
            return text;
        }

        /// <summary>The text <c>src/vr/components/VrLocation.vue</c> renders for one location.</summary>
        public static string VrLocationText(string location, string hint, string groupName, string instanceDisplayName = "")
        {
            location = location ?? string.Empty;
            var text = location;
            var parsed = Parse(location);
            var instanceName = parsed.InstanceName;
            if (!string.IsNullOrEmpty(instanceDisplayName))
                instanceName = instanceDisplayName;
            if (parsed.IsOffline)
                text = "Offline";
            else if (parsed.IsPrivate)
                text = "Private";
            else if (parsed.IsTraveling)
                text = "Traveling";
            else if (!string.IsNullOrEmpty(hint))
            {
                if (parsed.InstanceId.Length > 0)
                    text = $"{hint} #{instanceName} {parsed.AccessTypeName}";
                else
                    text = hint;
            }
            else if (parsed.WorldId.Length > 0)
            {
                if (parsed.InstanceId.Length > 0)
                    text = $" #{instanceName} {parsed.AccessTypeName}";
                else
                    text = location;
            }
            if (!string.IsNullOrEmpty(groupName))
                text += $"({groupName})";
            return text;
        }
    }

    /// <summary>
    /// The native replacement for <c>src/vr/Vr.vue</c>'s state and event handlers. Data producers call
    /// <c>AppApi.ExecuteVrOverlayFunction(function, json)</c>; the host feeds those pairs to <see cref="Apply"/>.
    /// Time-dependent work runs in <see cref="Tick"/>.
    /// </summary>
    public sealed class VrOverlayState
    {
        public VrOverlayConfig Config { get; private set; } = new VrOverlayConfig();
        public string CurrentCulture { get; set; } = "en-gb";
        public string CurrentTime { get; private set; } = string.Empty;
        public bool CpuUsageEnabled { get; private set; }
        public string CpuUsage { get; private set; } = "0";
        public bool PcUptimeEnabled { get; private set; }
        public string PcUptime { get; private set; } = string.Empty;
        public string CustomInfo { get; set; } = string.Empty;
        public int OnlineFriendCount { get; private set; }
        public VrNowPlaying NowPlaying { get; private set; } = new VrNowPlaying();
        public long NowPlayingStartedMs { get; private set; }
        /// <summary>The clock the renderer animates with, advanced by events and <see cref="Advance"/>.</summary>
        public long NowMs { get; private set; }
        public VrLastLocation LastLocation { get; private set; } = new VrLastLocation();
        public string LastLocationTimer { get; private set; } = string.Empty;
        public string OnlineForTimer { get; private set; } = string.Empty;
        public List<JObject> WristFeed { get; private set; } = new List<JObject>();
        public List<string[]> Devices { get; private set; } = new List<string[]>();
        public int DeviceCount { get; private set; }
        public int NotificationOpacity { get; private set; } = 100;
        public List<VrHudFeedEntry> HudFeed { get; private set; } = new List<VrHudFeedEntry>();
        public List<JObject> HudTimeout { get; private set; } = new List<JObject>();
        public bool IsHmdDisabled { get; private set; }
        public bool IsWristDisabled { get; private set; }
        public List<VrNotification> Notifications { get; } = new List<VrNotification>();

        // Noty defaults used by src/plugins/noty.js + noty/lib/noty.js: fadeIn 1s, then openFlow runs
        // 100 ms later (starting the timeout/progress), close is zoomOut 1s, and 5 bars show at once.
        public const int MaxVisibleNotifications = 5;
        public const long NotificationOpenMs = 1000;
        public const long NotificationOpenFlowDelayMs = 100;
        public const long NotificationTimeoutStartMs = NotificationOpenMs + NotificationOpenFlowDelayMs;
        public const long NotificationCloseMs = 1000;

        /// <summary>Raised when the CPU/uptime settings ask the host to start or stop the system monitor.</summary>
        public Action<bool> SystemMonitorToggleRequested { get; set; }

        /// <summary>Raised when the overlay's app language changes.</summary>
        public Action<string> LanguageChanged { get; set; }

        /// <summary>Translation hook for unit labels; falls back to the English unit letters.</summary>
        public Func<string, string> Translate { get; set; }

        public bool SystemMonitorEnabled => Config.VrOverlayCpuUsage || Config.PcUptimeOnFeed;

        /// <summary>
        /// Applies one queued overlay function. Returns false when the function is unknown or its payload could not be
        /// parsed, matching the HTML overlay's "log and continue" behaviour.
        /// </summary>
        public bool Apply(string function, string json, long nowMs = 0)
        {
            NowMs = Math.Max(NowMs, nowMs);
            try
            {
                switch (function)
                {
                    case "configUpdate":
                        ConfigUpdate(json);
                        return true;
                    case "updateOnlineFriendCount":
                        OnlineFriendCount = ParseIntValue(json);
                        return true;
                    case "nowPlayingUpdate":
                        NowPlayingUpdate(json, nowMs);
                        return true;
                    case "lastLocationUpdate":
                        LastLocationUpdate(json);
                        return true;
                    case "wristFeedUpdate":
                        WristFeedUpdate(json);
                        return true;
                    case "playNoty":
                        PlayNoty(json, nowMs);
                        return true;
                    case "notyClear":
                        ClearNotifications(nowMs);
                        return true;
                    case "addEntryHudFeed":
                        AddEntryHudFeed(json, nowMs);
                        return true;
                    case "updateHudFeedTag":
                        UpdateHudFeedTag(json);
                        return true;
                    case "updateHudTimeout":
                        UpdateHudTimeout(json);
                        return true;
                    case "setDatetimeFormat":
                        return true;
                    case "setAppLanguage":
                        return true;
                    default:
                        return false;
                }
            }
            catch (Exception)
            {
                return false;
            }
        }

        private void ConfigUpdate(string json)
        {
            var previousCpu = CpuUsageEnabled;
            var previousUptime = PcUptimeEnabled;
            Config = VrOverlayConfig.FromJson(ParseObject(json));
            if (Config.IsWristDisabled)
                IsWristDisabled = true;
            if (!Config.OverlayNotifications)
                IsHmdDisabled = false;
            HudFeed.Clear();
            HudTimeout.Clear();
            UpdateFeedLength();

            var cpu = Config.VrOverlayCpuUsage;
            var uptime = Config.PcUptimeOnFeed;
            if (cpu != previousCpu || uptime != previousUptime)
            {
                CpuUsageEnabled = cpu;
                PcUptimeEnabled = uptime;
                SystemMonitorToggleRequested?.Invoke(cpu || uptime);
            }

            if (Config.NotificationOpacity != NotificationOpacity)
                NotificationOpacity = Config.NotificationOpacity;

            LanguageChanged?.Invoke(Config.AppLanguage);
        }

        private void NowPlayingUpdate(string json, long nowMs)
        {
            var wasPlaying = NowPlaying.Playing;
            NowPlaying = VrNowPlaying.FromJson(ParseObject(json));
            if (NowPlaying.Playing && !wasPlaying)
                NowPlayingStartedMs = Math.Max(NowMs, nowMs);
            else if (!NowPlaying.Playing)
                NowPlayingStartedMs = 0;
            UpdateFeedLength();
        }

        private void LastLocationUpdate(string json)
        {
            LastLocation = VrLastLocation.FromJson(ParseObject(json));
        }

        private void WristFeedUpdate(string json)
        {
            var array = ParseArray(json);
            var list = new List<JObject>(array.Count);
            foreach (var token in array)
            {
                if (token is JObject item)
                    list.Add((JObject)item.DeepClone());
            }
            WristFeed = list;
            UpdateFeedLength();
        }

        public void UpdateFeedLength()
        {
            if (WristFeed.Count == 0)
                return;
            var length = 19;
            if (!Config.HideDevicesFromFeed)
            {
                length -= 2;
                if (DeviceCount > 8)
                    length -= 1;
            }
            if (NowPlaying.Playing)
                length -= 1;
            if (length < WristFeed.Count)
                WristFeed.RemoveRange(length, WristFeed.Count - length);
        }

        private void PlayNoty(string json, long nowMs)
        {
            var payload = ParseObject(json);
            if (payload == null)
                return;
            var noty = payload["noty"] as JObject;
            if (noty == null)
                return;
            var message = payload["message"].Str();
            var image = payload["image"].Str();
            var spans = FormatNotificationSpans(noty, message);
            if (spans.Count == 0)
                return;
            Notifications.Add(new VrNotification
            {
                Noty = (JObject)noty.DeepClone(),
                Message = message,
                Image = image,
                CreatedAtMs = nowMs,
                TimeoutMs = Math.Max(0L, (long)Config.NotificationTimeout),
                Theme = Config.NotificationTheme,
                Position = Config.NotificationPosition,
                Spans = spans
            });
            ShowPendingNotifications(nowMs);
        }

        private void ClearNotifications(long nowMs)
        {
            // Noty.closeAll() closes only the bars currently in its Store: queued bars are not there yet, so they
            // stay queued and show once a closing bar finishes its zoomOut animation.
            foreach (var notification in Notifications)
            {
                if (!notification.IsQueued && !notification.IsClosing)
                    notification.ClosingAtMs = nowMs;
            }
        }

        private int VisibleNotificationCount()
        {
            var count = 0;
            foreach (var notification in Notifications)
            {
                if (!notification.IsQueued)
                    count++;
            }
            return count;
        }

        private void ShowPendingNotifications(long nowMs)
        {
            foreach (var notification in Notifications)
            {
                if (VisibleNotificationCount() >= MaxVisibleNotifications)
                    break;
                if (notification.IsQueued)
                    notification.ShownAtMs = nowMs;
            }
        }

        /// <summary>
        /// Runs Noty's show/queue/close timeline up to <paramref name="nowMs"/>: queued bars take a free slot,
        /// timed bars start closing after fade-in + 100 ms + the timeout, and closed bars hand their slot to the next
        /// queued bar after their 1 s zoomOut animation. Returns whether any timeline state changed.
        /// </summary>
        public bool Advance(long nowMs)
        {
            NowMs = Math.Max(NowMs, nowMs);
            var changed = false;
            while (true)
            {
                var next = long.MaxValue;
                VrNotification closing = null;
                VrNotification finishing = null;
                foreach (var notification in Notifications)
                {
                    if (notification.IsQueued)
                        continue;
                    if (notification.IsClosing)
                    {
                        var finishAt = notification.ClosingAtMs + NotificationCloseMs;
                        if (finishAt < next)
                        {
                            next = finishAt;
                            finishing = notification;
                            closing = null;
                        }
                    }
                    else if (notification.TimeoutMs > 0)
                    {
                        var closeAt = notification.ShownAtMs + NotificationTimeoutStartMs + notification.TimeoutMs;
                        if (closeAt < next)
                        {
                            next = closeAt;
                            closing = notification;
                            finishing = null;
                        }
                    }
                }

                if (next > nowMs)
                    break;
                if (closing != null)
                {
                    closing.ClosingAtMs = next;
                    changed = true;
                }
                else if (finishing != null)
                {
                    Notifications.Remove(finishing);
                    ShowPendingNotifications(next);
                    changed = true;
                }
                else
                {
                    break;
                }
            }
            return changed;
        }

        /// <summary>Whether the renderer has a continuous CSS-like animation to draw at <paramref name="nowMs"/>.</summary>
        public bool HasContinuousAnimation(long nowMs)
        {
            if (NowPlaying.Playing && !string.IsNullOrEmpty(NowPlaying.Name))
                return true;
            foreach (var notification in Notifications)
            {
                if (notification.IsQueued)
                    continue;
                if (notification.IsClosing)
                {
                    if (nowMs < notification.ClosingAtMs + NotificationCloseMs)
                        return true;
                    continue;
                }
                if (nowMs < notification.ShownAtMs + NotificationOpenMs)
                    return true;
                if (notification.TimeoutMs > 0 &&
                    nowMs < notification.ShownAtMs + NotificationTimeoutStartMs + notification.TimeoutMs + NotificationCloseMs)
                    return true;
            }
            if (Config.MinimalFeed)
            {
                foreach (var feed in WristFeed)
                {
                    var type = feed["type"].Str();
                    if (type == "OnPlayerJoining" || (type == "GPS" && feed["isTraveling"].Bool()))
                        return true;
                }
            }
            foreach (var entry in HudFeed)
            {
                if (entry.Data?["type"].Str() == "ChangeAvatar" && !entry.Data["inCache"].Bool())
                    return true;
            }
            return false;
        }

        private void AddEntryHudFeed(string json, long nowMs)
        {
            var data = ParseObject(json) ?? new JObject();
            var displayName = data["displayName"].Str();
            var text = data["text"].Str();
            var combo = 1;
            for (var i = HudFeed.Count - 1; i >= 0; i--)
            {
                var item = HudFeed[i];
                if (item.Data["displayName"].Str() == displayName && item.Data["text"].Str() == text)
                {
                    combo = item.Combo + 1;
                    HudFeed.RemoveAt(i);
                }
            }
            var clone = (JObject)data.DeepClone();
            clone["time"] = nowMs;
            HudFeed.Insert(0, new VrHudFeedEntry { Data = clone, Time = nowMs, Combo = combo });
            CleanHudFeed(nowMs);
        }

        private void UpdateHudFeedTag(string json)
        {
            var reference = ParseObject(json);
            if (reference == null)
                return;
            var userId = reference["userId"].Str();
            var colour = reference["colour"];
            foreach (var item in HudFeed)
            {
                if (item.Data["userId"].Str() == userId)
                    item.Data["colour"] = colour?.DeepClone();
            }
        }

        private void UpdateHudTimeout(string json)
        {
            var array = ParseArray(json);
            var list = new List<JObject>(array.Count);
            foreach (var token in array)
            {
                if (token is JObject item)
                    list.Add((JObject)item.DeepClone());
            }
            HudTimeout = list;
        }

        public void CleanHudFeed(long nowMs)
        {
            for (var i = HudFeed.Count - 1; i >= 0; i--)
            {
                if (HudFeed[i].Time + Config.PhotonOverlayMessageTimeout < nowMs)
                    HudFeed.RemoveAt(i);
            }
            if (HudFeed.Count > 10)
                HudFeed.RemoveRange(10, HudFeed.Count - 10);
        }

        /// <summary>
        /// Refreshes the clock text the way the overlay page's stats loop does. The host calls this about twice a
        /// second, along with <see cref="SetCpuUsage"/>, <see cref="SetPcUptime"/>, <see cref="UpdateDevices"/> and
        /// <see cref="Tick"/> for the rest of the old loop.
        /// </summary>
        public void UpdateClock(DateTimeOffset nowLocal)
        {
            CurrentTime = FormatCurrentTime(nowLocal, CurrentCulture, Config.DtHour12);
        }

        public static string FormatCurrentTime(DateTimeOffset now, string cultureName, bool hour12)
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
            var date = now.ToString(NormalizeShortDatePattern(culture), culture);
            var separator = culture.DateTimeFormat.TimeSeparator;
            var timePattern = hour12
                ? $"h'{separator.Replace("'", "''")}'mm'{separator.Replace("'", "''")}'ss tt"
                : $"HH'{separator.Replace("'", "''")}'mm'{separator.Replace("'", "''")}'ss";
            var time = now.ToString(timePattern, culture);
            // Match Vr.vue's toLocaleDateString(...).replace(' AM', ' am').replace(' PM', ' pm').replace(',', '')
            if ((string.IsNullOrWhiteSpace(cultureName) ? "en-gb" : cultureName).StartsWith("en", StringComparison.OrdinalIgnoreCase))
                time = time.Replace(" AM", " am").Replace(" PM", " pm");
            return $"{date} {time}".Replace(",", string.Empty);
        }

        private static string NormalizeShortDatePattern(CultureInfo culture)
        {
            var pattern = culture.DateTimeFormat.ShortDatePattern;
            var builder = new System.Text.StringBuilder(pattern.Length + 2);
            for (var i = 0; i < pattern.Length; i++)
            {
                var c = pattern[i];
                if (c == 'y' || c == 'M' || c == 'd')
                {
                    while (i + 1 < pattern.Length && pattern[i + 1] == c)
                        i++;
                    builder.Append(c == 'y' ? "yyyy" : c == 'M' ? "MM" : "dd");
                }
                else
                {
                    builder.Append(c);
                }
            }
            return builder.ToString();
        }

        public void Tick(long nowMs)
        {
            Advance(nowMs);
            if (LastLocation.Date != 0)
                LastLocationTimer = TimeToText(NowMs - LastLocation.Date);
            else
                LastLocationTimer = string.Empty;
            if (LastLocation.OnlineFor != 0)
                OnlineForTimer = TimeToText(NowMs - LastLocation.OnlineFor);
            else
                OnlineForTimer = string.Empty;

            if (CpuUsageEnabled == false)
                CpuUsage = "0";
            if (PcUptimeEnabled == false)
                PcUptime = string.Empty;

            CleanHudFeed(NowMs);
        }

        public void SetCpuUsage(float percent)
        {
            if (!CpuUsageEnabled)
                return;
            CpuUsage = Math.Round(percent, MidpointRounding.AwayFromZero).ToString("0", CultureInfo.InvariantCulture);
        }

        public void SetPcUptime(double milliseconds)
        {
            if (!PcUptimeEnabled || milliseconds <= 0)
                return;
            PcUptime = TimeToText(milliseconds);
        }

        /// <summary>
        /// Mirrors the stats loop's device transform in <c>Vr.vue</c>: base stations are counted together as one
        /// entry, the rest are sorted by kind then connected first, and devices are cleared while hidden.
        /// </summary>
        public void UpdateDevices(IEnumerable<string[]> devices)
        {
            if (Config.HideDevicesFromFeed)
            {
                Devices = new List<string[]>();
                return;
            }
            var deviceList = new List<string[]>();
            var baseStations = 0;
            if (devices != null)
            {
                foreach (var raw in devices)
                {
                    if (raw == null)
                        continue;
                    var device = (string[])raw.Clone();
                    if (device.Length > 3)
                        device[3] = ParseIntString(device[3]);
                    if (device.Length < 4)
                    {
                        var padded = new string[4];
                        Array.Copy(device, padded, device.Length);
                        for (var i = device.Length; i < 4; i++)
                            padded[i] = string.Empty;
                        device = padded;
                    }
                    if (device[0] == "base" && device[1] == "connected")
                    {
                        baseStations++;
                    }
                    else
                    {
                        deviceList.Add(device);
                    }
                }
            }
            deviceList = deviceList
                .OrderBy(d => DeviceValue(d[0]))
                .OrderBy(d => StatusRank(d.Length > 1 ? d[1] : string.Empty))
                .ToList();
            DeviceCount = deviceList.Count;
            if (baseStations > 0)
            {
                deviceList.Add(new[] { "base", "connected", string.Empty, baseStations.ToString(CultureInfo.InvariantCulture) });
                DeviceCount += 1;
            }
            Devices = deviceList;
            UpdateFeedLength();
        }

        private static int DeviceValue(string kind)
        {
            if (kind == "headset")
                return 0;
            if (kind == "leftController")
                return 1;
            if (kind == "rightController")
                return 2;
            if ((kind ?? string.Empty).ToLowerInvariant().Contains("controller"))
                return 3;
            if (kind == "tracker" || kind == "base")
                return 4;
            return 5;
        }

        private static int StatusRank(string status)
        {
            if (status == "connected")
                return -1;
            if (status == "disconnected")
                return 1;
            return 0;
        }

        /// <summary>Mirrors JavaScript's <c>parseInt(value, 10).toString()</c> from Vr.vue's stats loop.</summary>
        internal static string ParseIntString(string value)
        {
            if (string.IsNullOrEmpty(value))
                return double.NaN.ToString(CultureInfo.InvariantCulture);
            var i = 0;
            while (i < value.Length && char.IsWhiteSpace(value[i]))
                i++;
            var negative = false;
            if (i < value.Length && (value[i] == '+' || value[i] == '-'))
            {
                negative = value[i] == '-';
                i++;
            }
            var start = i;
            while (i < value.Length && value[i] >= '0' && value[i] <= '9')
                i++;
            if (i == start)
                return double.NaN.ToString(CultureInfo.InvariantCulture);
            double parsed = 0;
            for (var j = start; j < i; j++)
                parsed = parsed * 10 + (value[j] - '0');
            if (negative)
                parsed = -parsed;
            if (double.IsInfinity(parsed))
                parsed = negative ? double.MinValue : double.MaxValue;
            return ((long)parsed).ToString(CultureInfo.InvariantCulture);
        }

        /// <summary>Ported from <c>timeToText</c> in <c>src/shared/utils/base/format.js</c>.</summary>
        public string TimeToText(double milliseconds)
        {
            if (double.IsNaN(milliseconds))
                return string.Empty;
            long n = (long)Math.Floor(milliseconds / 1000d);
            var parts = new List<string>();
            if (n < 0)
                n = -n;
            if (n >= 31536000)
            {
                parts.Add($"{n / 31536000}{UnitLabel("y")}");
                n %= 31536000;
            }
            if (n >= 86400)
            {
                parts.Add($"{n / 86400}{UnitLabel("d")}");
                n %= 86400;
            }
            if (n >= 3600)
            {
                parts.Add($"{n / 3600}{UnitLabel("h")}");
                n %= 3600;
            }
            if (n >= 60)
            {
                parts.Add($"{n / 60}{UnitLabel("m")}");
                n %= 60;
            }
            if (parts.Count == 0 && n < 60)
            {
                n = (long)(Math.Floor((n + 2.5d) / 5d) * 5d);
                parts.Add($"{n}{UnitLabel("s")}");
            }
            return string.Join(" ", parts);
        }

        private string UnitLabel(string unit)
        {
            var translated = Translate?.Invoke("common.time_units." + unit);
            return string.IsNullOrEmpty(translated) ? unit : translated;
        }

        public List<VrTextSpan> FormatNotificationSpans(JObject noty, string message)
        {
            var spans = new List<VrTextSpan>();
            var type = noty["type"].Str();
            var displayName = noty["displayName"].Str();
            void Bold(string text) => spans.Add(new VrTextSpan(text, true));
            void Plain(string text) => spans.Add(new VrTextSpan(text));
            void Italic(string text) => spans.Add(new VrTextSpan(text, false, true));

            switch (type)
            {
                case "OnPlayerJoined":
                    Bold(displayName); Plain(" has joined");
                    break;
                case "OnPlayerLeft":
                    Bold(displayName); Plain(" has left");
                    break;
                case "OnPlayerJoining":
                    Bold(displayName); Plain(" is joining");
                    break;
                case "GPS":
                    Bold(displayName); Plain(" is in "); Plain(VrParsedLocation.DisplayLocation(noty["location"].Str(), noty["worldName"].Str(), noty["groupName"].Str()));
                    break;
                case "Online":
                    {
                        var locationName = string.Empty;
                        if (!string.IsNullOrEmpty(noty["worldName"].Str()))
                            locationName = $" to {VrParsedLocation.DisplayLocation(noty["location"].Str(), noty["worldName"].Str(), noty["groupName"].Str())}";
                        Bold(displayName); Plain($" has logged in{locationName}");
                        break;
                    }
                case "Offline":
                    Bold(displayName); Plain(" has logged out");
                    break;
                case "Status":
                    Bold(displayName); Plain(" status is now "); Italic(noty["status"].Str()); Plain($" {noty["statusDescription"].Str()}");
                    break;
                case "invite":
                    {
                        var details = noty["details"] as JObject;
                        Bold(noty["senderUsername"].Str());
                        Plain($" has invited you to {VrParsedLocation.DisplayLocation(details?["worldId"].Str(), details?["worldName"].Str(), string.Empty)}{message}");
                        break;
                    }
                case "requestInvite":
                    Bold(noty["senderUsername"].Str()); Plain($" has requested an invite {message}");
                    break;
                case "inviteResponse":
                    Bold(noty["senderUsername"].Str()); Plain($" has responded to your invite {message}");
                    break;
                case "requestInviteResponse":
                    Bold(noty["senderUsername"].Str()); Plain($" has responded to your invite request {message}");
                    break;
                case "friendRequest":
                    Bold(noty["senderUsername"].Str()); Plain(" has sent you a friend request");
                    break;
                case "Friend":
                    Bold(displayName); Plain(" is now your friend");
                    break;
                case "Unfriend":
                    Bold(displayName); Plain(" is no longer your friend");
                    break;
                case "TrustLevel":
                    Bold(displayName); Plain($" trust level is now {noty["trustLevel"].Str()}");
                    break;
                case "DisplayName":
                    Bold(noty["previousDisplayName"].Str()); Plain($" changed their name to {displayName}");
                    break;
                case "Bio":
                    Bold(displayName); Plain(" updated their bio");
                    break;
                case "boop":
                    Plain(noty["message"].Str());
                    break;
                case "groupChange":
                    Bold(noty["senderUsername"].Str()); Plain($" {noty["message"].Str()}");
                    break;
                case "group.announcement":
                case "group.event.created":
                case "group.event.starting":
                case "group.informative":
                case "group.invite":
                case "group.joinRequest":
                case "group.transfer":
                case "group.queueReady":
                case "instance.closed":
                case "External":
                    Plain(noty["message"].Str());
                    break;
                case "PortalSpawn":
                    if (!string.IsNullOrEmpty(noty["displayName"].Str()))
                    {
                        Bold(displayName);
                        Plain($" has spawned a portal to {VrParsedLocation.DisplayLocation(noty["instanceId"].Str(), noty["worldName"].Str(), noty["groupName"].Str())}");
                    }
                    else
                    {
                        Plain("User has spawned a portal");
                    }
                    break;
                case "AvatarChange":
                    Bold(displayName); Plain($" changed into avatar {noty["name"].Str()}");
                    break;
                case "ChatBoxMessage":
                    Bold(displayName); Plain($" said {noty["text"].Str()}");
                    break;
                case "Event":
                    Plain(noty["data"].Str());
                    break;
                case "VideoPlay":
                    Bold("Now playing:"); Plain($" {noty["notyName"].Str()}");
                    break;
                case "BlockedOnPlayerJoined":
                    Plain("Blocked user "); Bold(displayName); Plain(" has joined");
                    break;
                case "BlockedOnPlayerLeft":
                    Plain("Blocked user "); Bold(displayName); Plain(" has left");
                    break;
                case "MutedOnPlayerJoined":
                    Plain("Muted user "); Bold(displayName); Plain(" has joined");
                    break;
                case "MutedOnPlayerLeft":
                    Plain("Muted user "); Bold(displayName); Plain(" has left");
                    break;
                case "Blocked":
                    Bold(displayName); Plain(" has blocked you");
                    break;
                case "Unblocked":
                    Bold(displayName); Plain(" has unblocked you");
                    break;
                case "Muted":
                    Bold(displayName); Plain(" has muted you");
                    break;
                case "Unmuted":
                    Bold(displayName); Plain(" has unmuted you");
                    break;
            }

            spans.RemoveAll(span => string.IsNullOrEmpty(span.Text));
            return spans.Count == 0 || spans.All(span => string.IsNullOrWhiteSpace(span.Text)) ? new List<VrTextSpan>() : spans;
        }

        private static JObject ParseObject(string json)
        {
            if (string.IsNullOrWhiteSpace(json))
                return null;
            return JToken.Parse(json) as JObject;
        }

        private static JArray ParseArray(string json)
        {
            if (string.IsNullOrWhiteSpace(json))
                return new JArray();
            return JToken.Parse(json) as JArray ?? new JArray();
        }

        private static int ParseIntValue(string value)
        {
            if (string.IsNullOrWhiteSpace(value))
                return 0;
            var trimmed = value.Trim().Trim('"');
            if (int.TryParse(trimmed, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed))
                return parsed;
            if (double.TryParse(trimmed, NumberStyles.Float, CultureInfo.InvariantCulture, out var d))
                return (int)d;
            return 0;
        }
    }

    internal static class VrJsonExtensions
    {
        public static string Str(this JToken token, string fallback = "")
        {
            if (token == null || token.Type == JTokenType.Null || token.Type == JTokenType.Undefined)
                return fallback;
            if (token.Type == JTokenType.String)
                return token.Value<string>() ?? fallback;
            return token.ToString(Formatting.None);
        }

        public static bool Bool(this JToken token, bool fallback = false)
        {
            if (token == null || token.Type == JTokenType.Null || token.Type == JTokenType.Undefined)
                return fallback;
            if (token.Type == JTokenType.Boolean)
                return token.Value<bool>();
            if (bool.TryParse(token.ToString(), out var parsed))
                return parsed;
            return fallback;
        }

        public static long Long(this JToken token, long fallback = 0)
        {
            if (token == null || token.Type == JTokenType.Null || token.Type == JTokenType.Undefined)
                return fallback;
            if (token.Type == JTokenType.Integer)
                return token.Value<long>();
            if (token.Type == JTokenType.Float)
                return (long)token.Value<double>();
            if (double.TryParse(token.ToString(), NumberStyles.Float, CultureInfo.InvariantCulture, out var parsed))
                return (long)parsed;
            return fallback;
        }

        public static int Int(this JToken token, int fallback = 0)
        {
            return (int)token.Long(fallback);
        }

        public static double Dbl(this JToken token, double fallback = 0)
        {
            if (token == null || token.Type == JTokenType.Null || token.Type == JTokenType.Undefined)
                return fallback;
            if (token.Type == JTokenType.Integer || token.Type == JTokenType.Float)
                return token.Value<double>();
            if (double.TryParse(token.ToString(), NumberStyles.Float, CultureInfo.InvariantCulture, out var parsed))
                return parsed;
            return fallback;
        }
    }
}
