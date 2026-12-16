using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using Newtonsoft.Json.Linq;
using SkiaSharp;
using VRCX.VrOverlay;
using Xunit;

namespace VRCX.Tests
{
    public class NativeOverlayTests
    {
        private static string ConfigJson(
            bool minimalFeed = false,
            bool background = false,
            bool cpu = false,
            bool uptime = false,
            bool hideDevices = false,
            int timeout = 0,
            int photonTimeout = 0,
            string theme = "relax",
            string position = "topCenter",
            int opacity = 100,
            string language = "en",
            bool hour12 = false,
            bool wristDisabled = false)
        {
            return $@"{{
                ""overlayNotifications"": true,
                ""hideDevicesFromFeed"": {(hideDevices ? "true" : "false")},
                ""vrOverlayCpuUsage"": {(cpu ? "true" : "false")},
                ""minimalFeed"": {(minimalFeed ? "true" : "false")},
                ""notificationPosition"": ""{position}"",
                ""notificationTimeout"": {timeout},
                ""photonOverlayMessageTimeout"": {photonTimeout},
                ""notificationTheme"": ""{theme}"",
                ""backgroundEnabled"": {(background ? "true" : "false")},
                ""dtHour12"": {(hour12 ? "true" : "false")},
                ""pcUptimeOnFeed"": {(uptime ? "true" : "false")},
                ""appLanguage"": ""{language}"",
                ""notificationOpacity"": {opacity},
                ""isWristDisabled"": {(wristDisabled ? "true" : "false")}
            }}";
        }

        private static string FeedArray(int count)
        {
            var items = Enumerable.Range(0, count).Select(i =>
                $@"{{""type"":""Offline"",""displayName"":""User {i}"",""created_at"": {1700000000000 + i * 1000}}}");
            return "[" + string.Join(",", items) + "]";
        }

        private static VrOverlayState NewState(string configJson = null, long now = 0)
        {
            var state = new VrOverlayState();
            Assert.True(state.Apply("configUpdate", configJson ?? ConfigJson(), now));
            return state;
        }

        [Fact]
        public void ConfigUpdate_parses_fields_and_toggles_the_system_monitor_only_on_change()
        {
            var state = new VrOverlayState();
            var toggles = new List<bool>();
            state.SystemMonitorToggleRequested = enabled => toggles.Add(enabled);

            Assert.True(state.Apply("configUpdate", ConfigJson(cpu: true, background: true, minimalFeed: true, opacity: 80)));
            Assert.True(state.Config.VrOverlayCpuUsage);
            Assert.True(state.Config.BackgroundEnabled);
            Assert.True(state.Config.MinimalFeed);
            Assert.Equal(80, state.NotificationOpacity);
            Assert.Equal(new[] { true }, toggles);

            Assert.True(state.Apply("configUpdate", ConfigJson(cpu: true, background: true, minimalFeed: true, opacity: 80)));
            Assert.Equal(new[] { true }, toggles);

            Assert.True(state.Apply("configUpdate", ConfigJson(cpu: false, background: true, minimalFeed: true, opacity: 80)));
            Assert.Equal(new[] { true, false }, toggles);
        }

        [Fact]
        public void ConfigUpdate_resets_hud_feed_and_reports_language()
        {
            var state = NewState(ConfigJson(photonTimeout: 5000), 1000);
            var languages = new List<string>();
            state.LanguageChanged = language => languages.Add(language);
            Assert.True(state.Apply("addEntryHudFeed", @"{""displayName"":""A"",""text"":""hello""}", 1000));
            Assert.True(state.Apply("updateHudTimeout", @"[{""displayName"":""A"",""time"":2}]", 1000));
            Assert.Single(state.HudFeed);
            Assert.Single(state.HudTimeout);

            Assert.True(state.Apply("configUpdate", ConfigJson(language: "ja"), 2000));
            Assert.Empty(state.HudFeed);
            Assert.Empty(state.HudTimeout);
            Assert.Equal(new[] { "ja" }, languages);
        }

        [Fact]
        public void WristFeed_is_trimmed_to_the_visible_length()
        {
            var state = NewState();
            Assert.True(state.Apply("wristFeedUpdate", FeedArray(25)));
            Assert.Equal(17, state.WristFeed.Count); // 19 - 2 (devices not hidden)

            Assert.True(state.Apply("nowPlayingUpdate", @"{""name"":""Video"",""playing"":true,""percentage"":25}"));
            Assert.Equal(16, state.WristFeed.Count);

            var devices = Enumerable.Range(0, 9)
                .Select(i => new[] { "tracker", "connected", "", "50", "Running_OK" })
                .ToArray();
            state.UpdateDevices(devices);
            Assert.Equal(15, state.WristFeed.Count);
            Assert.Equal(9, state.DeviceCount);

            Assert.True(state.Apply("nowPlayingUpdate", @"{""name"":"""",""playing"":false}"));
            var hidden = NewState(ConfigJson(hideDevices: true));
            Assert.True(hidden.Apply("wristFeedUpdate", FeedArray(25)));
            Assert.Equal(19, hidden.WristFeed.Count);
        }

        [Fact]
        public void Devices_count_base_stations_once_and_sort_connected_first()
        {
            var state = NewState();
            state.UpdateDevices(new[]
            {
                new[] { "tracker", "disconnected", "", "50", "Running_OK" },
                new[] { "base", "connected", "", "", "" },
                new[] { "leftController", "connected", "", "85", "Running_OK" },
                new[] { "base", "connected", "", "", "" },
                new[] { "headset", "connected", "charging", "77", "Running_OK" }
            });

            Assert.Equal(4, state.DeviceCount);
            Assert.Equal("headset", state.Devices[0][0]);
            Assert.Equal("leftController", state.Devices[1][0]);
            Assert.Equal("tracker", state.Devices[2][0]);
            Assert.Equal("base", state.Devices[3][0]);
            Assert.Equal("2", state.Devices[3][3]);
        }

        [Fact]
        public void Devices_are_cleared_while_hidden()
        {
            var state = NewState();
            state.UpdateDevices(new[] { new[] { "headset", "connected", "", "100", "Running_OK" } });
            Assert.Single(state.Devices);

            Assert.True(state.Apply("configUpdate", ConfigJson(hideDevices: true)));
            state.UpdateDevices(new[] { new[] { "headset", "connected", "", "100", "Running_OK" } });
            Assert.Empty(state.Devices);
        }

        [Fact]
        public void Hud_feed_combines_duplicates_updates_tags_and_expires()
        {
            var state = NewState(ConfigJson(photonTimeout: 5000), 1000);
            Assert.True(state.Apply("addEntryHudFeed", @"{""displayName"":""Alice"",""text"":""spawned"",""userId"":""usr_1""}", 1000));
            Assert.True(state.Apply("addEntryHudFeed", @"{""displayName"":""Alice"",""text"":""spawned"",""userId"":""usr_1""}", 1100));
            Assert.Single(state.HudFeed);
            Assert.Equal(2, state.HudFeed[0].Combo);
            Assert.Equal(1100, state.HudFeed[0].Time);

            Assert.True(state.Apply("updateHudFeedTag", @"{""userId"":""usr_1"",""colour"":""#ff0000""}", 1200));
            Assert.Equal("#ff0000", state.HudFeed[0].Data["colour"].ToString());

            for (var i = 0; i < 15; i++)
                Assert.True(state.Apply("addEntryHudFeed", $@"{{""displayName"":""User {i}"",""text"":""event""}}", 1200 + i));
            Assert.Equal(10, state.HudFeed.Count);

            state.Tick(1214 + 5001);
            Assert.Empty(state.HudFeed);
        }

        [Fact]
        public void Hud_add_entry_combines_with_a_still_present_duplicate_and_cleans_after_insert()
        {
            var state = NewState(ConfigJson(photonTimeout: 1000), 0);
            Assert.True(state.Apply("addEntryHudFeed", @"{""displayName"":""A"",""text"":""x""}", 100));
            Assert.True(state.Apply("addEntryHudFeed", @"{""displayName"":""A"",""text"":""x""}", 5000));
            Assert.Single(state.HudFeed);
            Assert.Equal(2, state.HudFeed[0].Combo);

            Assert.True(state.Apply("addEntryHudFeed", @"{""displayName"":""B"",""text"":""y""}", 7000));
            Assert.True(state.Apply("addEntryHudFeed", @"{""displayName"":""A"",""text"":""x""}", 7001));
            Assert.Equal(2, state.HudFeed.Count);
            Assert.Equal(1, state.HudFeed.Single(entry => entry.Data["displayName"].ToString() == "A").Combo);
        }

        [Fact]
        public void Hud_timeout_replaces_the_previous_list()
        {
            var state = NewState();
            Assert.True(state.Apply("updateHudTimeout", @"[{""displayName"":""A"",""time"":2}]"));
            Assert.Single(state.HudTimeout);
            Assert.True(state.Apply("updateHudTimeout", "[]"));
            Assert.Empty(state.HudTimeout);
        }

        [Fact]
        public void Notifications_create_spans_and_expire_after_the_configured_timeout()
        {
            var state = NewState(ConfigJson(timeout: 5000, theme: "sunset", position: "topLeft"), 1000);
            Assert.True(state.Apply(
                "playNoty",
                @"{""noty"":{""type"":""OnPlayerJoined"",""displayName"":""Alice""},""message"":"""",""image"":""""}",
                1000));
            Assert.Single(state.Notifications);
            var notification = state.Notifications[0];
            Assert.Equal("sunset", notification.Theme);
            Assert.Equal("topLeft", notification.Position);
            Assert.Equal(5000, notification.TimeoutMs);
            Assert.Equal("Alice has joined", string.Concat(notification.Spans.Select(s => s.Text)));
            Assert.True(notification.Spans[0].Bold);

            state.Tick(5999);
            Assert.Single(state.Notifications);
            state.Tick(6000);
            Assert.Empty(state.Notifications);
        }

        [Fact]
        public void Notification_text_covers_the_rich_play_noty_cases()
        {
            var state = new VrOverlayState();
            var spans = state.FormatNotificationSpans(
                Newtonsoft.Json.Linq.JObject.Parse(@"{""type"":""Status"",""displayName"":""Bob"",""status"":""busy"",""statusDescription"":""Do Not Disturb""}"),
                string.Empty);
            Assert.Equal("Bob status is now busy Do Not Disturb", string.Concat(spans.Select(s => s.Text)));
            Assert.Contains(spans, span => span.Italic && span.Text == "busy");

            spans = state.FormatNotificationSpans(
                Newtonsoft.Json.Linq.JObject.Parse(@"{""type"":""GPS"",""displayName"":""Cara"",""location"":""wrld_1:123~hidden(usr_a)~region(eu)"",""worldName"":""World""}"),
                string.Empty);
            Assert.Equal("Cara is in World friends+", string.Concat(spans.Select(s => s.Text)));

            spans = state.FormatNotificationSpans(
                Newtonsoft.Json.Linq.JObject.Parse(@"{""type"":""DisplayName"",""displayName"":""New"",""previousDisplayName"":""Old""}"),
                string.Empty);
            Assert.Equal("Old changed their name to New", string.Concat(spans.Select(s => s.Text)));

            Assert.Empty(state.FormatNotificationSpans(Newtonsoft.Json.Linq.JObject.Parse(@"{""type"":""Unknown""}"), string.Empty));
            Assert.True(state.Apply("playNoty", @"{""noty"":{""type"":""Unknown""},""message"":""""}", 10));
            Assert.Empty(state.Notifications);
        }

        [Fact]
        public void NotyClear_removes_notifications_and_unknown_functions_are_ignored()
        {
            var state = NewState(ConfigJson(timeout: 0), 10);
            Assert.True(state.Apply("playNoty", @"{""noty"":{""type"":""boop"",""message"":""boop!""}}", 10));
            Assert.Single(state.Notifications);
            Assert.True(state.Apply("notyClear", ""));
            Assert.Empty(state.Notifications);
            Assert.False(state.Apply("notAFunction", "{}", 10));
            Assert.False(state.Apply("configUpdate", "not json", 10));
        }

        [Fact]
        public void Update_online_friend_count_accepts_plain_number_and_json_literal()
        {
            var state = NewState();
            Assert.True(state.Apply("updateOnlineFriendCount", "42"));
            Assert.Equal(42, state.OnlineFriendCount);
            Assert.True(state.Apply("updateOnlineFriendCount", "\"7\""));
            Assert.Equal(7, state.OnlineFriendCount);
            Assert.True(state.Apply("updateOnlineFriendCount", "not a number"));
            Assert.Equal(0, state.OnlineFriendCount);
        }

        [Fact]
        public void Stats_format_timers_cpu_uptime_and_clock()
        {
            var state = NewState(ConfigJson(cpu: true, uptime: true, hour12: true), 0);
            state.CurrentCulture = "en-US";
            Assert.True(state.Apply("lastLocationUpdate", @"{""date"": 1000000, ""location"": """", ""name"": """", ""onlineFor"": 500000}"));
            state.Tick(1000000 + 60000);
            Assert.Equal("1m", state.LastLocationTimer);
            state.Tick(500000 + 3600000);
            Assert.Equal("1h", state.OnlineForTimer);

            state.SetCpuUsage(37.6f);
            Assert.Equal("38", state.CpuUsage);
            state.SetPcUptime(90000);
            Assert.Equal("1m", state.PcUptime);

            state.UpdateClock(new DateTimeOffset(2026, 12, 16, 15, 4, 5, TimeSpan.Zero));
            Assert.Equal("12/16/2026 3:04:05 pm", state.CurrentTime);

            var state24 = NewState(ConfigJson(cpu: false, uptime: false, hour12: false));
            state24.CurrentCulture = "en-US";
            state24.UpdateClock(new DateTimeOffset(2026, 12, 16, 15, 4, 5, TimeSpan.Zero));
            Assert.Equal("12/16/2026 15:04:05", state24.CurrentTime);

            state24.CurrentCulture = "en-GB";
            state24.UpdateClock(new DateTimeOffset(2026, 12, 16, 15, 4, 5, TimeSpan.Zero));
            Assert.Equal("16/12/2026 15:04:05", state24.CurrentTime);

            state24.CurrentCulture = "ja-JP";
            state24.UpdateClock(new DateTimeOffset(2026, 12, 16, 15, 4, 5, TimeSpan.Zero));
            Assert.Equal("2026/12/16 15:04:05", state24.CurrentTime);
        }

        [Fact]
        public void TimeToText_matches_the_shared_format_helper()
        {
            var state = new VrOverlayState();
            Assert.Equal("0s", state.TimeToText(1000));
            Assert.Equal("1m", state.TimeToText(60000));
            Assert.Equal("1h", state.TimeToText(3600000));
            Assert.Equal("1d 1h 1m", state.TimeToText(90061000));
            Assert.Equal("0s", state.TimeToText(0));
            Assert.Equal("0s", state.TimeToText(-1000));
        }

        [Fact]
        public void Location_helpers_match_the_overlay_location_text()
        {
            var parsed = VrParsedLocation.Parse("wrld_1:123~hidden(usr_a)~region(eu)");
            Assert.Equal("wrld_1", parsed.WorldId);
            Assert.Equal("123", parsed.InstanceName);
            Assert.Equal("friends+", parsed.AccessTypeName);
            Assert.Equal("eu", parsed.Region);
            Assert.True(VrParsedLocation.Parse("private:private").IsPrivate);
            Assert.Equal("Offline", VrParsedLocation.VrLocationText("offline:offline", "ignored", ""));
            Assert.Equal("World #123 friends+", VrParsedLocation.VrLocationText("wrld_1:123~hidden(usr_a)~region(eu)", "World", ""));
            Assert.Equal("World", VrParsedLocation.VrLocationText("wrld_1", "World", ""));
            Assert.Equal("World public(Group)", VrParsedLocation.DisplayLocation("wrld_1:123", "World", "Group"));
        }

        [Fact]
        public void Renderer_draws_the_wrist_background_border_and_feed()
        {
            using var renderer = new VrOverlayRenderer();
            using var bitmap = new SKBitmap(new SKImageInfo(
                VrOverlayRenderer.WristWidth,
                VrOverlayRenderer.WristHeight,
                SKColorType.Rgba8888,
                SKAlphaType.Premul));
            using var canvas = new SKCanvas(bitmap);

            var transparent = NewState(ConfigJson(background: false));
            canvas.Clear(SKColors.Transparent);
            renderer.RenderWrist(transparent, canvas);
            var corner = bitmap.GetPixel(0, 0);
            Assert.Equal(0, corner.Alpha); // rounded corner stays transparent
            var center = bitmap.GetPixel(250, 250);
            Assert.Equal(0, center.Alpha);

            var withBackground = NewState(ConfigJson(background: true));
            canvas.Clear(SKColors.Transparent);
            renderer.RenderWrist(withBackground, canvas);
            var background = bitmap.GetPixel(250, 250);
            Assert.Equal(new SKColor(0x18, 0x18, 0x1b).Red, background.Red);
            Assert.Equal(255, background.Alpha);
            var border = bitmap.GetPixel(256, 0);
            Assert.True(border.Alpha > 0);

            var beforeText = BitmapChecksum(bitmap);
            Assert.True(withBackground.Apply("wristFeedUpdate", FeedArray(3)));
            Assert.True(withBackground.Apply("lastLocationUpdate", @"{""playerList"": [{}], ""friendList"": [{}]}"));
            withBackground.Tick(2000);
            canvas.Clear(SKColors.Transparent);
            renderer.RenderWrist(withBackground, canvas);
            Assert.NotEqual(beforeText, BitmapChecksum(bitmap));
        }

        [Fact]
        public void Renderer_draws_hmd_notifications_progress_pie_and_hud()
        {
            using var renderer = new VrOverlayRenderer();
            using var bitmap = new SKBitmap(new SKImageInfo(
                VrOverlayRenderer.HmdWidth,
                VrOverlayRenderer.HmdHeight,
                SKColorType.Rgba8888,
                SKAlphaType.Premul));
            using var canvas = new SKCanvas(bitmap);

            var state = NewState(ConfigJson(timeout: 5000, theme: "sunset", position: "topCenter"), 1000);
            canvas.Clear(SKColors.Transparent);
            renderer.RenderHmd(state, canvas);
            Assert.Equal(0, bitmap.GetPixel(500, 50).Alpha);

            Assert.True(state.Apply("playNoty", @"{""noty"":{""type"":""boop"",""message"":""hello""}}", 1000));
            canvas.Clear(SKColors.Transparent);
            renderer.RenderHmd(state, canvas);
            var notification = bitmap.GetPixel(180, 20);
            Assert.Equal(0xff, notification.Alpha);
            Assert.Equal(new SKColor(0x07, 0x3b, 0x4c).Red, notification.Red);
            Assert.Equal(0x3b, notification.Green);

            Assert.True(state.Apply("lastLocationUpdate", @"{""progressPie"": true}"));
            Assert.True(state.Apply("nowPlayingUpdate", @"{""percentage"": 50, ""playing"": true, ""name"": ""Video"", ""remainingText"": ""1:00""}"));
            canvas.Clear(SKColors.Transparent);
            renderer.RenderHmd(state, canvas);
            Assert.True(bitmap.GetPixel(90, 60).Alpha > 0); // right half of the pie is drawn
            Assert.Equal(0, bitmap.GetPixel(30, 60).Alpha); // left half is not

            Assert.True(state.Apply("addEntryHudFeed", @"{""displayName"":""Alice"",""text"":""said hi""}", 1100));
            Assert.True(state.Apply("updateHudTimeout", @"[{""displayName"":""Alice"",""time"":2}]", 1100));
            var beforeHud = BitmapChecksum(bitmap);
            canvas.Clear(SKColors.Transparent);
            renderer.RenderHmd(state, canvas);
            Assert.NotEqual(beforeHud, BitmapChecksum(bitmap));
        }

        [Fact]
        public void Host_renders_the_shared_bgra_frame_when_dirty()
        {
            using var host = new VrOverlayHost();
            Assert.True(host.ApplyEvent("configUpdate", ConfigJson(background: true, theme: "sunset", timeout: 5000), 1000));
            Assert.True(host.IsDirty);
            Assert.True(host.RenderIfDirty());
            Assert.Equal(1, host.FrameVersion);
            Assert.False(host.IsDirty);
            Assert.False(host.RenderIfDirty());
            Assert.Equal(1, host.FrameVersion);

            // Combined frame is 1024 wide, 1536 rows; wrist panel top-left, HMD panel at row 512.
            Assert.Equal(VrOverlayRenderer.SharedWidth * VrOverlayRenderer.SharedHeight * 4, host.FrameBytes.Length);
            var wristOffset = (250 * VrOverlayRenderer.SharedWidth + 250) * 4;
            Assert.Equal(0x1b, host.FrameBytes[wristOffset]); // B
            Assert.Equal(0x18, host.FrameBytes[wristOffset + 1]); // G
            Assert.Equal(0x18, host.FrameBytes[wristOffset + 2]); // R
            Assert.Equal(255, host.FrameBytes[wristOffset + 3]); // A

            Assert.True(host.ApplyEvent("playNoty", @"{""noty"":{""type"":""boop"",""message"":""hi""}}", 1000));
            Assert.True(host.RenderIfDirty());
            Assert.Equal(2, host.FrameVersion);
            var notyOffset = ((512 + 20) * VrOverlayRenderer.SharedWidth + 180) * 4;
            Assert.Equal(0x4c, host.FrameBytes[notyOffset]); // sunset #073b4c in BGRA
            Assert.Equal(0x3b, host.FrameBytes[notyOffset + 1]);
            Assert.Equal(0x07, host.FrameBytes[notyOffset + 2]);
            Assert.Equal(255, host.FrameBytes[notyOffset + 3]);
        }

        [Fact]
        public void Host_drains_the_overlay_function_queue_once()
        {
            using var host = new VrOverlayHost();
            var queue = new System.Collections.Concurrent.ConcurrentQueue<KeyValuePair<string, string>>();
            queue.Enqueue(new KeyValuePair<string, string>("updateOnlineFriendCount", "12"));
            queue.Enqueue(new KeyValuePair<string, string>("wristFeedUpdate", FeedArray(4)));
            queue.Enqueue(new KeyValuePair<string, string>("notAFunction", "{}"));

            Assert.Equal(3, host.DrainQueue(queue, 1000));
            Assert.Empty(queue);
            Assert.Equal(12, host.State.OnlineFriendCount);
            Assert.Equal(4, host.State.WristFeed.Count);
            Assert.Equal(0, host.DrainQueue(queue, 1000));
            Assert.True(host.RenderIfDirty());
            Assert.Equal(1, host.FrameVersion);
        }

        [Fact]
        public void Host_update_stats_marks_changes_dirty_and_keeps_steady_stats_clean()
        {
            using var host = new VrOverlayHost();
            Assert.True(host.ApplyEvent("configUpdate", ConfigJson(cpu: true, uptime: true, hour12: true), 0));
            host.State.CurrentCulture = "en-US";
            var now = new DateTimeOffset(2026, 12, 16, 15, 4, 5, TimeSpan.Zero);
            var devices = new[] { new[] { "headset", "connected", "", "85", "Running_OK" } };
            host.UpdateStats(now, 1000, devices, 12.4f, 90000);
            Assert.Equal("12", host.State.CpuUsage);
            Assert.Equal("1m", host.State.PcUptime);
            Assert.Single(host.State.Devices);
            Assert.Equal("12/16/2026 3:04:05 pm", host.State.CurrentTime);
            Assert.True(host.RenderIfDirty());
            var version = host.FrameVersion;

            host.UpdateStats(now, 1000, devices, 12.4f, 90000);
            Assert.False(host.IsDirty);
            Assert.False(host.RenderIfDirty());
            Assert.Equal(version, host.FrameVersion);

            host.UpdateStats(now.AddSeconds(1), 2000, devices, 12.4f, 91000);
            Assert.True(host.IsDirty);
            Assert.True(host.RenderIfDirty());
            Assert.Equal(version + 1, host.FrameVersion);
        }

        [Fact]
        public void Host_reset_clears_overlay_state_and_keeps_the_callbacks()
        {
            using var host = new VrOverlayHost();
            var toggles = new List<bool>();
            host.State.SystemMonitorToggleRequested = enabled => toggles.Add(enabled);
            Assert.True(host.ApplyEvent("configUpdate", ConfigJson(cpu: true, timeout: 5000), 1000));
            Assert.True(host.ApplyEvent("playNoty", @"{""noty"":{""type"":""boop"",""message"":""hi""}}", 1000));
            Assert.Single(host.State.Notifications);
            Assert.Equal(new[] { true }, toggles);

            host.Reset();
            Assert.Empty(host.State.Notifications);
            Assert.False(host.State.Config.VrOverlayCpuUsage);
            Assert.True(host.IsDirty);

            Assert.True(host.ApplyEvent("configUpdate", ConfigJson(cpu: true), 2000));
            Assert.Equal(new[] { true, true }, toggles);
            Assert.True(host.RenderIfDirty());
        }

        [Fact]
        public void Device_icon_paths_follow_the_overlay_template()
        {
            Assert.Equal("vr/headset_quest_status_off.png", VrOverlayAssets.GetDeviceIconPath("headset", "disconnected", "", "85"));
            Assert.Equal("vr/headset_quest_status_ready_charging.png", VrOverlayAssets.GetDeviceIconPath("headset", "connected", "charging", "85"));
            Assert.Equal("vr/headset_quest_status_ready_low.png", VrOverlayAssets.GetDeviceIconPath("headset", "connected", "", "19"));
            Assert.Equal("vr/headset_quest_status_ready.png", VrOverlayAssets.GetDeviceIconPath("headset", "connected", "", "20"));
            Assert.Equal("vr/left_controller_status_off.png", VrOverlayAssets.GetDeviceIconPath("leftController", "disconnected", "", "70"));
            Assert.Equal("vr/right_controller_status_ready_low.png", VrOverlayAssets.GetDeviceIconPath("rightController", "connected", "", "10"));
            Assert.Equal("vr/controller_status_ready.png", VrOverlayAssets.GetDeviceIconPath("controller", "connected", "", "80"));
            Assert.Equal("vr/tracker_status_ready_charging.png", VrOverlayAssets.GetDeviceIconPath("tracker", "connected", "charging", "80"));
            Assert.Equal("vr/base_status_off.png", VrOverlayAssets.GetDeviceIconPath("base", "disconnected", "", "100"));
            Assert.Equal("vr/base_status_ready.png", VrOverlayAssets.GetDeviceIconPath("base", "connected", "", "100"));
            Assert.Null(VrOverlayAssets.GetDeviceIconPath("unknown", "connected", "", "50"));
        }

        [Fact]
        public void Assets_draw_region_flags_and_read_translations_with_english_fallback()
        {
            var root = Path.Combine(Path.GetTempPath(), "vrcx-overlay-assets-" + Guid.NewGuid().ToString("N"));
            var imageRoot = Path.Combine(root, "images");
            var i18nRoot = Path.Combine(root, "i18n");
            Directory.CreateDirectory(imageRoot);
            Directory.CreateDirectory(i18nRoot);
            try
            {
                using (var sprite = new SKBitmap(432, 520))
                using (var spriteCanvas = new SKCanvas(sprite))
                {
                    spriteCanvas.Clear(SKColors.Transparent);
                    using var paint = new SKPaint { Color = new SKColor(0xff, 0x00, 0x00) };
                    spriteCanvas.DrawRect(new SKRect(72, 52, 144, 104), paint); // jp = col 1, row 1
                    using var data = sprite.Encode(SKEncodedImageFormat.Png, 100);
                    File.WriteAllBytes(Path.Combine(imageRoot, "flags.png"), data.ToArray());
                }
                File.WriteAllText(
                    Path.Combine(i18nRoot, "ja.json"),
                    @"{""vr"":{""status"":{""cpu"":""CPU-ja"",""timer"":""Timer-ja""}},""common"":{""time_units"":{""m"":""分""}}}");
                File.WriteAllText(
                    Path.Combine(i18nRoot, "en.json"),
                    @"{""vr"":{""status"":{""cpu"":""CPU-en""}},""common"":{""time_units"":{""m"":""m""}}}");

                using var assets = new VrOverlayAssets(new[] { imageRoot }, new[] { i18nRoot });
                Assert.Equal(new[] { imageRoot }, assets.ImageRoots);
                Assert.True(assets.HasRegionFlag("jp"));
                Assert.Equal("CPU-ja", assets.Translate("ja", "vr.status.cpu"));
                Assert.Equal("分", assets.Translate("ja", "common.time_units.m"));
                Assert.Equal("CPU-en", assets.Translate("fr", "vr.status.cpu"));
                Assert.Null(assets.Translate("ja", "missing.key"));

                using var bitmap = new SKBitmap(new SKImageInfo(40, 30, SKColorType.Rgba8888, SKAlphaType.Premul));
                using var canvas = new SKCanvas(bitmap);
                canvas.Clear(SKColors.Transparent);
                Assert.True(assets.TryDrawRegionFlag(canvas, "jp", new SKRect(0, 0, 40, 30)));
                var pixel = bitmap.GetPixel(20, 15);
                Assert.True(pixel.Red > 240);
                Assert.Equal(0, pixel.Green);
                Assert.Equal(0, pixel.Blue);

                using var none = new VrOverlayAssets(Array.Empty<string>(), Array.Empty<string>());
                Assert.False(none.HasRegionFlag("jp"));
                Assert.False(none.TryDrawRegionFlag(canvas, "jp", new SKRect(0, 0, 10, 10)));
            }
            finally
            {
                Directory.Delete(root, true);
            }
        }

        [Fact]
        public void Renderer_draws_device_icons_from_assets_with_text_fallback()
        {
            var imageRoot = Path.Combine(Path.GetTempPath(), "vrcx-overlay-icons-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(Path.Combine(imageRoot, "vr"));
            try
            {
                using (var icon = new SKBitmap(50, 32))
                using (var iconCanvas = new SKCanvas(icon))
                {
                    iconCanvas.Clear(new SKColor(0x00, 0xff, 0x00));
                    using var data = icon.Encode(SKEncodedImageFormat.Png, 100);
                    File.WriteAllBytes(Path.Combine(imageRoot, "vr", "headset_quest_status_ready.png"), data.ToArray());
                }

                using var assets = new VrOverlayAssets(new[] { imageRoot }, Array.Empty<string>());
                using var renderer = new VrOverlayRenderer(assets);
                using var bitmap = new SKBitmap(new SKImageInfo(512, 512, SKColorType.Rgba8888, SKAlphaType.Premul));
                using var canvas = new SKCanvas(bitmap);
                var state = NewState(ConfigJson(background: true));
                state.UpdateDevices(new[] { new[] { "headset", "connected", "", "85", "Running_OK" } });

                canvas.Clear(SKColors.Transparent);
                renderer.RenderWrist(state, canvas);
                var iconPixel = bitmap.GetPixel(30, 430);
                Assert.True(iconPixel.Alpha > 0);
                Assert.True(iconPixel.Green > 200);
                Assert.True(iconPixel.Red < 20); // blended over the dark wrist background at the template's 0.9 opacity
                var iconChecksum = BitmapChecksum(bitmap);

                using var emptyAssets = new VrOverlayAssets(Array.Empty<string>(), Array.Empty<string>());
                using var fallback = new VrOverlayRenderer(emptyAssets);
                canvas.Clear(SKColors.Transparent);
                fallback.RenderWrist(state, canvas);
                Assert.NotEqual(iconChecksum, BitmapChecksum(bitmap));
                var anyText = false;
                for (var y = 421; y < 460 && !anyText; y++)
                {
                    for (var x = 10; x < 58; x++)
                    {
                        if (bitmap.GetPixel(x, y).Alpha > 0)
                        {
                            anyText = true;
                            break;
                        }
                    }
                }
                Assert.True(anyText);
            }
            finally
            {
                Directory.Delete(imageRoot, true);
            }
        }

        [Fact]
        public void Host_uses_the_selected_language_for_translations_and_reset_keeps_them()
        {
            var i18nRoot = Path.Combine(Path.GetTempPath(), "vrcx-overlay-i18n-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(i18nRoot);
            try
            {
                File.WriteAllText(
                    Path.Combine(i18nRoot, "ja.json"),
                    @"{""vr"":{""status"":{""cpu"":""CPU-ja"",""timer"":""Timer-ja"",""players"":""P-ja"",""online"":""O-ja""}},""common"":{""time_units"":{""m"":""分""}}}");
                using var assets = new VrOverlayAssets(Array.Empty<string>(), new[] { i18nRoot });
                using var host = new VrOverlayHost(assets);
                Assert.True(host.ApplyEvent("configUpdate", ConfigJson(language: "ja"), 0));
                Assert.Equal("CPU-ja", host.State.Translate("vr.status.cpu"));
                host.State.CurrentCulture = "en-US";
                Assert.True(host.ApplyEvent("lastLocationUpdate", @"{""date"": 1000000}", 0));
                host.State.Tick(1060000);
                Assert.Equal("1分", host.State.LastLocationTimer);

                host.Reset();
                Assert.Equal("CPU-ja", host.State.Translate("vr.status.cpu"));
                Assert.True(host.ApplyEvent("lastLocationUpdate", @"{""date"": 1000000}", 0));
                host.State.Tick(1060000);
                Assert.Equal("1分", host.State.LastLocationTimer);

                Assert.True(host.ApplyEvent("configUpdate", ConfigJson(language: "en"), 0));
                Assert.Null(host.State.Translate("vr.status.cpu")); // no en.json in this fixture
            }
            finally
            {
                Directory.Delete(i18nRoot, true);
            }
        }

        [Fact]
        public void Location_text_appends_group_hint_and_reports_strict_instances()
        {
            Assert.Equal("World #123 friends+(Group)", VrParsedLocation.VrLocationText("wrld_1:123~hidden(usr_a)~region(eu)", "World", "Group"));
            Assert.True(VrParsedLocation.Parse("wrld_1:123~strict").Strict);
            Assert.False(VrParsedLocation.Parse("wrld_1:123").Strict);
        }

        [Fact]
        public void Lucide_icons_cover_the_overlay_imports()
        {
            var names = new[]
            {
                "AlertTriangle", "ArrowRight", "Ban", "Check", "Circle", "Download", "Footprints", "GraduationCap",
                "Heart", "HeartHandshake", "HeartPlus", "Info", "Loader2", "Megaphone", "MessageSquare", "Music",
                "NotebookPen", "Pencil", "Play", "Send", "Tag", "ThumbsDown", "TvMinimalPlay", "VolumeX", "Volume2",
                "X", "XCircle", "CalendarPlus", "CalendarCheck", "Clock"
            };
            using var bitmap = new SKBitmap(new SKImageInfo(40, 40, SKColorType.Rgba8888, SKAlphaType.Premul));
            using var canvas = new SKCanvas(bitmap);
            foreach (var name in names)
            {
                canvas.Clear(SKColors.Transparent);
                Assert.True(VrLucideIcons.Draw(canvas, name, 5, 5, 20, SKColors.White), name);
                Assert.NotEqual(0, BitmapChecksum(bitmap));
            }
            Assert.False(VrLucideIcons.Draw(canvas, "NotAnIcon", 5, 5, 20, SKColors.White));
        }

        [Fact]
        public void Minimal_wrist_feed_uses_icons_and_type_specific_wording()
        {
            using var assets = new VrOverlayAssets(Array.Empty<string>(), Array.Empty<string>());
            using var renderer = new VrOverlayRenderer(assets);
            var invite = JObject.Parse(
                @"{""type"":""invite"",""senderUsername"":""Alice"",""details"":{""worldId"":""wrld_1:123"",""worldName"":""World"",""inviteMessage"":""join""}}");

            var minimal = new List<VrOverlayRenderer.Span>();
            renderer.AppendWristFeedSpans(invite, true, minimal);
            Assert.Equal("Send", minimal[0].Icon);
            Assert.Equal("Alice", minimal[1].Text);
            Assert.DoesNotContain(minimal, span => span.Text.Contains("invited you"));
            Assert.Contains(minimal, span => span.Text.Contains("World"));

            var full = new List<VrOverlayRenderer.Span>();
            renderer.AppendWristFeedSpans(invite, false, full);
            Assert.Null(full[0].Icon);
            Assert.Equal("Alice", full[0].Text);
            Assert.Contains(full, span => span.Text == " has invited you to ");

            var joining = JObject.Parse(@"{""type"":""OnPlayerJoining"",""displayName"":""Bob""}");
            var joiningSpans = new List<VrOverlayRenderer.Span>();
            renderer.AppendWristFeedSpans(joining, true, joiningSpans);
            Assert.Equal(new[] { "Play", "Loader2" }, joiningSpans.Where(s => s.Icon != null).Select(s => s.Icon));

            var leaving = JObject.Parse(@"{""type"":""OnPlayerLeft"",""displayName"":""Bob""}");
            var leavingSpans = new List<VrOverlayRenderer.Span>();
            renderer.AppendWristFeedSpans(leaving, true, leavingSpans);
            Assert.Equal(180f, leavingSpans[0].IconRotation);

            var eventStarting = JObject.Parse(@"{""type"":""group.event.starting"",""message"":""Starts now""}");
            var minimalEvent = new List<VrOverlayRenderer.Span>();
            var fullEvent = new List<VrOverlayRenderer.Span>();
            renderer.AppendWristFeedSpans(eventStarting, true, minimalEvent);
            renderer.AppendWristFeedSpans(eventStarting, false, fullEvent);
            Assert.Equal("CalendarCheck", minimalEvent[0].Icon);
            Assert.Equal("Clock", fullEvent[0].Icon);

            var avatar = JObject.Parse(@"{""type"":""AvatarChange"",""displayName"":""Bob"",""releaseStatus"":""private"",""name"":""Avi""}");
            var avatarSpans = new List<VrOverlayRenderer.Span>();
            renderer.AppendWristFeedSpans(avatar, true, avatarSpans);
            Assert.Contains(avatarSpans, span => span.StatusDot == "ask me");
            Assert.DoesNotContain(avatarSpans, span => span.Text.Contains("changed into avatar"));
        }

        [Fact]
        public void Hud_spans_carry_status_dots_icons_and_margins()
        {
            using var assets = new VrOverlayAssets(Array.Empty<string>(), Array.Empty<string>());
            using var renderer = new VrOverlayRenderer(assets);
            var status = new VrHudFeedEntry
            {
                Combo = 2,
                Data = JObject.Parse(
                    @"{""type"":""ChangeStatus"",""displayName"":""Bob"",""previousStatus"":""active"",""status"":""busy"",""previousStatusDescription"":""Old"",""statusDescription"":""Busy now""}")
            };
            var spans = new List<VrOverlayRenderer.Span>();
            renderer.AppendHudSpans(status, spans);
            Assert.Contains(spans, span => span.Text == "Bob" && span.Style == VrOverlayRenderer.VrFontStyle.Bold);
            Assert.Contains(spans, span => span.StatusDot == "active" && span.StatusDotPixels == 20f && span.MarginLeft == 10f);
            Assert.Contains(spans, span => span.Icon == "ArrowRight" && span.IconPixels == 16f);
            Assert.Contains(spans, span => span.StatusDot == "busy");
            Assert.Contains(spans, span => span.Text == "Busy now" && span.MarginLeft == 10f);
            Assert.Contains(spans, span => span.Text == "x2" && span.MarginLeft == 10f);

            var avatar = new VrHudFeedEntry
            {
                Data = JObject.Parse(
                    @"{""type"":""ChangeAvatar"",""displayName"":""Bob"",""inCache"":false,""avatar"":{""name"":""Avi"",""releaseStatus"":""public""}}")
            };
            spans.Clear();
            renderer.AppendHudSpans(avatar, spans);
            Assert.Contains(spans, span => span.Icon == "Loader2" && span.IconPixels == 16f);
            Assert.Contains(spans, span => span.Text == "Avi");
            Assert.Contains(spans, span => span.Text == "(Public)");

            var joined = new VrHudFeedEntry
            {
                Data = JObject.Parse(
                    @"{""type"":""OnPlayerJoined"",""displayName"":""Cara"",""platform"":""Quest"",""inCache"":false,""avatar"":{""name"":""Avi""}}")
            };
            spans.Clear();
            renderer.AppendHudSpans(joined, spans);
            Assert.Contains(spans, span => span.Text == "Android");
            Assert.Contains(spans, span => span.Icon == "Download" && span.IconPixels == 16f);
        }

        private static long BitmapChecksum(SKBitmap bitmap)
        {
            long sum = 0;
            var bytes = bitmap.Bytes;
            for (var i = 0; i < bytes.Length; i++)
                sum = unchecked(sum * 31 + bytes[i]);
            return sum;
        }
    }
}
