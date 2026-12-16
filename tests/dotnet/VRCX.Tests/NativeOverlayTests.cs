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

            // Noty: fadeIn 1s, openFlow waits 100ms more, then the timeout runs, then zoomOut lasts 1s.
            Assert.Equal(1000, notification.ShownAtMs);
            Assert.Equal(-1, notification.ClosingAtMs);
            state.Tick(2099);
            Assert.False(notification.IsClosing);
            state.Tick(7100);
            Assert.True(notification.IsClosing);
            Assert.Equal(7100, notification.ClosingAtMs);
            state.Tick(8099);
            Assert.Single(state.Notifications);
            state.Tick(8100);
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
            Assert.True(state.Notifications[0].IsClosing);
            state.Tick(1010);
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
            // Let the 1s fadeIn animation finish: fadeIn keeps opacity at 0 at ShownAt.
            state.Advance(2000);
            canvas.Clear(SKColors.Transparent);
            renderer.RenderHmd(state, canvas);
            var notification = bitmap.GetPixel(180, 105); // topCenter box starts at HMD y=84.8
            Assert.Equal(0xff, notification.Alpha);
            Assert.Equal(new SKColor(0x07, 0x3b, 0x4c).Red, notification.Red);
            Assert.Equal(0x3b, notification.Green);

            Assert.True(state.Apply("lastLocationUpdate", @"{""progressPie"": true}", 2000));
            Assert.True(state.Apply("nowPlayingUpdate", @"{""percentage"": 50, ""playing"": true, ""name"": ""Video"", ""remainingText"": ""1:00""}", 2000));
            canvas.Clear(SKColors.Transparent);
            renderer.RenderHmd(state, canvas);
            Assert.True(bitmap.GetPixel(90, 964).Alpha > 0); // right half of the bottom-left pie is drawn
            Assert.Equal(0, bitmap.GetPixel(30, 964).Alpha); // left half is not

            Assert.True(state.Apply("addEntryHudFeed", @"{""displayName"":""Alice"",""text"":""said hi""}", 2100));
            Assert.True(state.Apply("updateHudTimeout", @"[{""displayName"":""Alice"",""time"":2}]", 2100));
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
            Assert.True(host.RenderIfDirty(2000)); // fadeIn finished
            Assert.Equal(2, host.FrameVersion);
            var notyOffset = ((512 + 105) * VrOverlayRenderer.SharedWidth + 180) * 4; // topCenter box at HMD y=84.8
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
                // One device fills the 490px flex row; the 50x32 icon is scaled to 20px high and centered.
                var iconPixel = bitmap.GetPixel(256, 424);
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
                for (var y = 410; y < 450 && !anyText; y++)
                {
                    for (var x = 230; x < 285; x++)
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
            Assert.True(joiningSpans.Single(s => s.Icon == "Loader2").IconSpin);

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
            Assert.Contains(spans, span => span.StatusDot == "active" && span.StatusDotPixels == 20f && span.MarginLeft == 10f && span.MarginRight == 3f);
            Assert.Contains(spans, span => span.Icon == "ArrowRight" && span.IconPixels == 16f);
            Assert.Contains(spans, span => span.StatusDot == "busy");
            Assert.Contains(spans, span => span.Text == "Busy now" && span.MarginLeft == 10f);
            Assert.Contains(spans, span => span.Text == "x2" && span.MarginLeft == 10f);

            var favorite = new VrHudFeedEntry
            {
                Data = JObject.Parse(@"{""type"":""ChatBoxMessage"",""displayName"":""Fav"",""text"":""hi"",""isFavorite"":true}")
            };
            spans.Clear();
            renderer.AppendHudSpans(favorite, spans);
            Assert.Equal(new SKColor(0xfb, 0xbf, 0x24), spans[0].Color); // favorite colour when colour is absent
            var friend = new VrHudFeedEntry
            {
                Data = JObject.Parse(@"{""type"":""ChatBoxMessage"",""displayName"":""Friend"",""text"":""hi"",""isFriend"":true}")
            };
            spans.Clear();
            renderer.AppendHudSpans(friend, spans);
            Assert.Equal(new SKColor(0xfa, 0xfa, 0xfa), spans[0].Color);
            var coloured = new VrHudFeedEntry
            {
                Data = JObject.Parse(@"{""type"":""ChatBoxMessage"",""displayName"":""Colour"",""text"":""hi"",""isFavorite"":true,""colour"":""#123456""}")
            };
            spans.Clear();
            renderer.AppendHudSpans(coloured, spans);
            Assert.Equal(new SKColor(0x12, 0x34, 0x56), spans[0].Color);

            var avatar = new VrHudFeedEntry
            {
                Data = JObject.Parse(
                    @"{""type"":""ChangeAvatar"",""displayName"":""Bob"",""inCache"":false,""avatar"":{""name"":""Avi"",""releaseStatus"":""public""}}")
            };
            spans.Clear();
            renderer.AppendHudSpans(avatar, spans);
            Assert.Contains(spans, span => span.Icon == "Loader2" && span.IconPixels == 16f && span.IconSpin);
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

        [Fact]
        public void Notification_queue_shows_five_and_promotes_after_close_animation()
        {
            var state = NewState(ConfigJson(timeout: 5000), 0);
            for (var i = 0; i < 6; i++)
                Assert.True(state.Apply("playNoty", $@"{{""noty"":{{""type"":""boop"",""message"":""m{i}""}}}}", 0));
            Assert.Equal(6, state.Notifications.Count);
            Assert.Equal(5, state.Notifications.Count(n => !n.IsQueued));
            Assert.True(state.Notifications[5].IsQueued);
            Assert.All(state.Notifications.Take(5), n => Assert.Equal(0, n.ShownAtMs));

            Assert.False(state.Advance(6099));
            Assert.All(state.Notifications, n => Assert.False(n.IsClosing));
            Assert.True(state.Advance(6100));
            Assert.All(state.Notifications.Take(5), n => Assert.Equal(6100, n.ClosingAtMs));
            Assert.True(state.Notifications[5].IsQueued);
            Assert.False(state.Advance(7099));
            Assert.Equal(6, state.Notifications.Count);
            Assert.True(state.Advance(7100));
            Assert.Single(state.Notifications);
            Assert.Equal("m5", string.Concat(state.Notifications[0].Spans.Select(s => s.Text)));
            Assert.Equal(7100, state.Notifications[0].ShownAtMs);
            Assert.True(state.HasContinuousAnimation(7101));
            Assert.True(state.Advance(13200));
            Assert.True(state.Notifications[0].IsClosing);
            Assert.True(state.Advance(14200));
            Assert.Empty(state.Notifications);
        }

        [Fact]
        public void NotyClear_closes_visible_bars_and_leaves_queued_bars_for_promotion()
        {
            var state = NewState(ConfigJson(timeout: 0), 0);
            for (var i = 0; i < 6; i++)
                Assert.True(state.Apply("playNoty", $@"{{""noty"":{{""type"":""boop"",""message"":""m{i}""}}}}", 0));
            Assert.True(state.Apply("notyClear", "", 100));
            Assert.All(state.Notifications.Take(5), n => Assert.True(n.IsClosing));
            Assert.True(state.Notifications[5].IsQueued);
            Assert.True(state.Advance(1100));
            Assert.Single(state.Notifications);
            Assert.Equal("m5", string.Concat(state.Notifications[0].Spans.Select(s => s.Text)));
            Assert.Equal(1100, state.Notifications[0].ShownAtMs);
        }

        [Fact]
        public void Notification_renderer_animates_fade_progress_zoom_and_positions()
        {
            using var renderer = new VrOverlayRenderer();
            using var bitmap = new SKBitmap(new SKImageInfo(
                VrOverlayRenderer.HmdWidth,
                VrOverlayRenderer.HmdHeight,
                SKColorType.Rgba8888,
                SKAlphaType.Premul));
            using var canvas = new SKCanvas(bitmap);

            var state = NewState(ConfigJson(timeout: 5000, theme: "sunset", position: "topCenter"), 0);
            Assert.True(state.Apply("playNoty", @"{""noty"":{""type"":""boop"",""message"":""hello""}}", 0));
            canvas.Clear(SKColors.Transparent);
            renderer.RenderHmd(state, canvas);
            Assert.Equal(0, bitmap.GetPixel(180, 105).Alpha); // fadeIn starts transparent

            state.Advance(500);
            canvas.Clear(SKColors.Transparent);
            renderer.RenderHmd(state, canvas);
            var half = bitmap.GetPixel(180, 105);
            Assert.InRange((int)half.Alpha, 1, 254);

            state.Advance(1000);
            canvas.Clear(SKColors.Transparent);
            renderer.RenderHmd(state, canvas);
            Assert.Equal(255, bitmap.GetPixel(180, 105).Alpha);

            // Progress bar (sunset: white at 0.2 opacity over #073b4c) fills the bar at openFlow+0 ...
            var barLeft = bitmap.GetPixel(200, 165);
            var barRight = bitmap.GetPixel(700, 165);
            Assert.True(barLeft.Red > 40);
            Assert.True(barRight.Red > 40);
            Assert.True(barLeft.Red < 100);

            // ... and is half width halfway through the timeout.
            state.Advance(1100 + 2500);
            canvas.Clear(SKColors.Transparent);
            renderer.RenderHmd(state, canvas);
            Assert.True(bitmap.GetPixel(200, 165).Red > 40);
            Assert.True(bitmap.GetPixel(700, 165).Red < 20);

            // zoomOut: starts opaque, fades/scales out, and Advance removes it at +1s.
            state.Advance(6100);
            canvas.Clear(SKColors.Transparent);
            renderer.RenderHmd(state, canvas);
            Assert.True(bitmap.GetPixel(500, 125).Alpha > 200);
            state.Advance(6600);
            canvas.Clear(SKColors.Transparent);
            renderer.RenderHmd(state, canvas);
            Assert.Equal(0, bitmap.GetPixel(500, 125).Alpha); // opacity reaches 0 at the 50% keyframe
            Assert.True(state.Advance(7100));
            Assert.Empty(state.Notifications);
        }

        [Fact]
        public void Notification_positions_match_noty_layouts_with_hmd_offset()
        {
            using var renderer = new VrOverlayRenderer();
            using var bitmap = new SKBitmap(new SKImageInfo(
                VrOverlayRenderer.HmdWidth, VrOverlayRenderer.HmdHeight, SKColorType.Rgba8888, SKAlphaType.Premul));
            using var canvas = new SKCanvas(bitmap);
            var cases = new[]
            {
                ("topCenter", 127.5f, 84.8f),
                ("topLeft", 20f, 28f),
                ("top", 51.2f, 8f),
                ("center", 127.5f, 469.5f),
                ("bottomCenter", 127.5f, 855.2f),
                ("bottom", 51.2f, 932f)
            };
            foreach (var (position, x, y) in cases)
            {
                var state = NewState(ConfigJson(timeout: 0, theme: "relax", position: position), 0);
                Assert.True(state.Apply("playNoty", @"{""noty"":{""type"":""boop"",""message"":""hi""}}", 0));
                state.Advance(2000);
                canvas.Clear(SKColors.Transparent);
                renderer.RenderHmd(state, canvas);
                Assert.True(bitmap.GetPixel((int)(x + 10), (int)(y + 10)).Alpha > 200, position);
                Assert.True(bitmap.GetPixel((int)(x + 768 - 10), (int)(y + 10)).Alpha > 200, position);
                Assert.Equal(0, bitmap.GetPixel((int)Math.Max(0, x - 4), (int)(y + 10)).Alpha);
                Assert.True(bitmap.GetPixel((int)(x + 10), (int)(y + 84 - 10)).Alpha > 200, position);
                Assert.Equal(0, bitmap.GetPixel((int)(x + 10), (int)Math.Min(1023, y + 90)).Alpha);
            }
        }

        [Fact]
        public void Notification_draws_floating_image_clipped_with_rounded_corners()
        {
            var root = Path.Combine(Path.GetTempPath(), "vrcx-noty-img-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(root);
            try
            {
                var imagePath = Path.Combine(root, "red.png");
                using (var img = new SKBitmap(10, 20))
                using (var imgCanvas = new SKCanvas(img))
                using (var red = new SKPaint { Color = SKColors.Red })
                {
                    imgCanvas.Clear(SKColors.Transparent);
                    imgCanvas.DrawRect(0, 0, 10, 20, red);
                    using var data = img.Encode(SKEncodedImageFormat.Png, 100);
                    File.WriteAllBytes(imagePath, data.ToArray());
                }
                using var renderer = new VrOverlayRenderer();
                using var bitmap = new SKBitmap(new SKImageInfo(
                    VrOverlayRenderer.HmdWidth, VrOverlayRenderer.HmdHeight, SKColorType.Rgba8888, SKAlphaType.Premul));
                using var canvas = new SKCanvas(bitmap);
                var state = NewState(ConfigJson(timeout: 0, theme: "relax", position: "topCenter"), 0);
                var json = Newtonsoft.Json.JsonConvert.SerializeObject(new
                {
                    noty = new { type = "boop", message = "hello" },
                    message = "",
                    image = imagePath
                });
                Assert.True(state.Apply("playNoty", json, 0));
                state.Advance(2000);
                canvas.Clear(SKColors.Transparent);
                renderer.RenderHmd(state, canvas);
                // 10x20 image scales to 42x84 at the relax content box (box at 127.5,84.8 + 2px border).
                var imagePixel = bitmap.GetPixel(140, 110);
                Assert.Equal(255, imagePixel.Red);
                Assert.Equal(0, imagePixel.Green);
                Assert.Equal(255, imagePixel.Alpha);
                // Outside the image, inside the white box.
                var boxPixel = bitmap.GetPixel(250, 110);
                Assert.Equal(255, boxPixel.Red);
                Assert.Equal(255, boxPixel.Green);
            }
            finally
            {
                Directory.Delete(root, true);
            }
        }

        [Fact]
        public void Progress_circle_uses_exact_percentage_at_the_bottom_left()
        {
            using var renderer = new VrOverlayRenderer();
            using var bitmap = new SKBitmap(new SKImageInfo(
                VrOverlayRenderer.HmdWidth, VrOverlayRenderer.HmdHeight, SKColorType.Rgba8888, SKAlphaType.Premul));
            using var canvas = new SKCanvas(bitmap);
            var state = NewState();
            Assert.True(state.Apply("lastLocationUpdate", @"{""progressPie"": true}"));
            Assert.True(state.Apply("nowPlayingUpdate", @"{""percentage"": 10, ""playing"": true, ""name"": ""Video""}"));
            canvas.Clear(SKColors.Transparent);
            renderer.RenderHmd(state, canvas);
            var inside10 = bitmap.GetPixel(80, 929); // 30 degrees clockwise from 12 o'clock
            var outside10 = bitmap.GetPixel(91, 938); // 50 degrees clockwise
            Assert.InRange((int)inside10.Alpha, 100, 160);
            Assert.Equal(0, outside10.Alpha);

            Assert.True(state.Apply("nowPlayingUpdate", @"{""percentage"": 20, ""playing"": true, ""name"": ""Video""}"));
            canvas.Clear(SKColors.Transparent);
            renderer.RenderHmd(state, canvas);
            Assert.True(bitmap.GetPixel(91, 938).Alpha > 100);

            Assert.True(state.Apply("nowPlayingUpdate", @"{""percentage"": 0, ""playing"": true, ""name"": ""Video""}"));
            canvas.Clear(SKColors.Transparent);
            renderer.RenderHmd(state, canvas);
            Assert.Equal(0, bitmap.GetPixel(80, 929).Alpha);
        }

        [Fact]
        public void Status_dots_apply_the_joinme_askme_and_busy_svg_masks()
        {
            using var bitmap = new SKBitmap(new SKImageInfo(40, 40, SKColorType.Rgba8888, SKAlphaType.Premul));
            using var canvas = new SKCanvas(bitmap);
            int Opaque(SKBitmap b)
            {
                var n = 0;
                for (var y = 0; y < b.Height; y++)
                    for (var x = 0; x < b.Width; x++)
                        if (b.GetPixel(x, y).Alpha > 128)
                            n++;
                return n;
            }

            canvas.Clear(SKColors.Transparent);
            VrOverlayRenderer.DrawStatusDot(canvas, "active", 5, 20, 20);
            var fullCircle = Opaque(bitmap);
            Assert.True(bitmap.GetPixel(15, 20).Alpha > 0);

            canvas.Clear(SKColors.Transparent);
            VrOverlayRenderer.DrawStatusDot(canvas, "join me", 5, 20, 20);
            Assert.Equal(0, bitmap.GetPixel(15, 20).Alpha); // triangular cutout at the centre
            Assert.True(bitmap.GetPixel(15, 12).Alpha > 0);
            var joinMeCount = Opaque(bitmap);
            Assert.InRange(joinMeCount, 1, fullCircle - 10);
            Assert.True(bitmap.GetPixel(8, 26).Alpha > 0);

            canvas.Clear(SKColors.Transparent);
            VrOverlayRenderer.DrawStatusDot(canvas, "ask me", 5, 20, 20);
            Assert.True(bitmap.GetPixel(20, 14).Alpha > 0); // top-right region
            Assert.Equal(0, bitmap.GetPixel(8, 26).Alpha); // bottom-left quadrant is masked out

            canvas.Clear(SKColors.Transparent);
            VrOverlayRenderer.DrawStatusDot(canvas, "busy", 5, 20, 20);
            Assert.Equal(0, bitmap.GetPixel(15, 20).Alpha); // horizontal bar cutout
            Assert.True(bitmap.GetPixel(15, 11).Alpha > 0);
            Assert.True(Opaque(bitmap) < fullCircle);
        }

        [Fact]
        public void Device_battery_parse_and_flex_cell_layout_match_vr_vue()
        {
            Assert.Equal("84", VrOverlayState.ParseIntString("84.5"));
            Assert.Equal("12", VrOverlayState.ParseIntString(" 12px"));
            Assert.Equal("-3", VrOverlayState.ParseIntString("-3.9"));
            Assert.Equal("NaN", VrOverlayState.ParseIntString("abc"));
            Assert.Equal("NaN", VrOverlayState.ParseIntString(""));

            var state = NewState();
            state.UpdateDevices(new[] { new[] { "headset", "connected", "", "84.5", "Running_OK" } });
            Assert.Equal("84", state.Devices[0][3]);

            var imageRoot = Path.Combine(Path.GetTempPath(), "vrcx-overlay-flex-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(Path.Combine(imageRoot, "vr"));
            try
            {
                void WriteIcon(string name, SKColor color)
                {
                    using var icon = new SKBitmap(40, 20);
                    using var ic = new SKCanvas(icon);
                    using var p = new SKPaint { Color = color };
                    ic.Clear(SKColors.Transparent);
                    ic.DrawRect(0, 0, 40, 20, p);
                    using var data = icon.Encode(SKEncodedImageFormat.Png, 100);
                    File.WriteAllBytes(Path.Combine(imageRoot, "vr", name), data.ToArray());
                }
                WriteIcon("headset_quest_status_ready.png", new SKColor(0x00, 0xff, 0x00));
                WriteIcon("left_controller_status_ready.png", new SKColor(0xff, 0x00, 0x00));

                using var assets = new VrOverlayAssets(new[] { imageRoot }, Array.Empty<string>());
                using var renderer = new VrOverlayRenderer(assets);
                using var bitmap = new SKBitmap(new SKImageInfo(512, 512, SKColorType.Rgba8888, SKAlphaType.Premul));
                using var canvas = new SKCanvas(bitmap);
                var devicesState = NewState(ConfigJson(background: true));
                devicesState.UpdateDevices(new[]
                {
                    new[] { "headset", "connected", "", "85", "Running_OK" },
                    new[] { "leftController", "connected", "", "50", "Running_OK" }
                });
                canvas.Clear(SKColors.Transparent);
                renderer.RenderWrist(devicesState, canvas);
                // Two 245px cells centered at x=133.5 and x=378.5; each 40x20 icon sits at y=414..434.
                var first = bitmap.GetPixel(133, 424);
                var second = bitmap.GetPixel(378, 424);
                Assert.True(first.Green > 200 && first.Red < 20);
                Assert.True(second.Red > 200 && second.Green < 20);
            }
            finally
            {
                Directory.Delete(imageRoot, true);
            }
        }

        [Fact]
        public void Wrist_animations_redraw_for_marquee_and_spinners()
        {
            using var renderer = new VrOverlayRenderer();
            using var bitmap = new SKBitmap(new SKImageInfo(512, 512, SKColorType.Rgba8888, SKAlphaType.Premul));
            using var canvas = new SKCanvas(bitmap);
            var state = NewState(ConfigJson(background: true, minimalFeed: true, hideDevices: true), 0);
            Assert.True(state.Apply("nowPlayingUpdate",
                @"{""name"":""A very long song title that scrolls across the wrist"",""playing"":true,""percentage"":25,""remainingText"":""1:00""}", 0));
            Assert.True(state.HasContinuousAnimation(0));
            state.Advance(2000);
            canvas.Clear(SKColors.Transparent);
            renderer.RenderWrist(state, canvas);
            var before = BitmapChecksum(bitmap);
            state.Advance(5000);
            canvas.Clear(SKColors.Transparent);
            renderer.RenderWrist(state, canvas);
            Assert.NotEqual(before, BitmapChecksum(bitmap));

            var spinner = NewState(ConfigJson(background: true, minimalFeed: true, hideDevices: true), 0);
            Assert.True(spinner.Apply("wristFeedUpdate",
                @"[{""type"":""OnPlayerJoining"",""displayName"":""Bob"",""created_at"":1700000000000}]", 0));
            Assert.True(spinner.HasContinuousAnimation(0));
            canvas.Clear(SKColors.Transparent);
            renderer.RenderWrist(spinner, canvas);
            var atStart = BitmapChecksum(bitmap);
            spinner.Advance(300);
            canvas.Clear(SKColors.Transparent);
            renderer.RenderWrist(spinner, canvas);
            Assert.NotEqual(atStart, BitmapChecksum(bitmap));
        }

        [Fact]
        public void Wrist_minimal_mode_still_shows_player_and_friend_counts()
        {
            using var renderer = new VrOverlayRenderer();
            using var bitmap = new SKBitmap(new SKImageInfo(512, 512, SKColorType.Rgba8888, SKAlphaType.Premul));
            using var canvas = new SKCanvas(bitmap);
            var empty = NewState(ConfigJson(background: true, minimalFeed: true, hideDevices: true));
            canvas.Clear(SKColors.Transparent);
            renderer.RenderWrist(empty, canvas);
            var emptyChecksum = BitmapChecksum(bitmap);

            var players = NewState(ConfigJson(background: true, minimalFeed: true, hideDevices: true));
            Assert.True(players.Apply("lastLocationUpdate", @"{""playerList"": [{}, {}, {}]}"));
            canvas.Clear(SKColors.Transparent);
            renderer.RenderWrist(players, canvas);
            var playersChecksum = BitmapChecksum(bitmap);
            Assert.NotEqual(emptyChecksum, playersChecksum);

            var withFriend = NewState(ConfigJson(background: true, minimalFeed: true, hideDevices: true));
            Assert.True(withFriend.Apply("lastLocationUpdate", @"{""playerList"": [{}, {}, {}], ""friendList"": [{}]}"));
            canvas.Clear(SKColors.Transparent);
            renderer.RenderWrist(withFriend, canvas);
            Assert.NotEqual(playersChecksum, BitmapChecksum(bitmap));
        }

        [Fact]
        public void Host_throttles_animation_frames_and_advances_notification_timeline()
        {
            using var host = new VrOverlayHost();
            Assert.True(host.ApplyEvent("configUpdate", ConfigJson(timeout: 5000), 0));
            Assert.True(host.ApplyEvent("playNoty", @"{""noty"":{""type"":""boop"",""message"":""hi""}}", 0));
            Assert.True(host.RenderIfDirty(1000));
            Assert.False(host.RenderIfDirty(1010)); // animation frame throttle (33 ms)
            Assert.True(host.RenderIfDirty(1040));
            Assert.True(host.RenderIfDirty(6100));
            Assert.True(host.State.Notifications[0].IsClosing);
            Assert.True(host.RenderIfDirty(7100));
            Assert.Empty(host.State.Notifications);
            Assert.False(host.RenderIfDirty(7133)); // nothing animating and not dirty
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
