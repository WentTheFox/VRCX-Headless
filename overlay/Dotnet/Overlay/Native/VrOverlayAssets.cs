using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using Newtonsoft.Json.Linq;
using SkiaSharp;

namespace VRCX.VrOverlay
{
    /// <summary>
    /// Finds and caches the upstream web assets the native VR overlay needs: the device status icons under
    /// <c>images/vr/</c>, the region flag sprite (<c>images/flags.png</c>) and the language JSON files under
    /// <c>assets/i18n/</c> (or <c>src/localization/</c> in a source checkout). Both the built Electron tree
    /// (<c>build/html</c>, unpacked beside the app) and the repository layout are searched from the assembly and
    /// working directories; an explicit constructor root overrides discovery. Missing files are tolerated so the
    /// renderer falls back to text instead of failing.
    /// </summary>
    public sealed class VrOverlayAssets : IDisposable
    {
        // Mirrors src/styles/flags.css: the 432x520 flags.png is a 6x10 grid of 72x52 cells.
        private const int FlagColumns = 6;
        private const int FlagCellWidth = 72;
        private const int FlagCellHeight = 52;

        private static readonly Dictionary<string, (int Col, int Row)> RegionFlags =
            new Dictionary<string, (int Col, int Row)>(StringComparer.OrdinalIgnoreCase)
            {
                ["us"] = (0, 0),
                ["usw"] = (0, 0),
                ["kr"] = (1, 0),
                ["ru"] = (2, 0),
                ["es"] = (3, 0),
                ["pt"] = (4, 0),
                ["cn"] = (5, 0),
                ["de"] = (0, 1),
                ["jp"] = (1, 1),
                ["fr"] = (2, 1),
                ["se"] = (3, 1),
                ["nl"] = (4, 1),
                ["pl"] = (5, 1),
                ["dk"] = (0, 2),
                ["no"] = (1, 2),
                ["it"] = (2, 2),
                ["th"] = (3, 2),
                ["fi"] = (4, 2),
                ["hu"] = (5, 2),
                ["cz"] = (0, 3),
                ["tr"] = (1, 3),
                ["ae"] = (2, 3),
                ["ro"] = (3, 3),
                ["vn"] = (4, 3),
                ["ua"] = (5, 3),
                ["gb"] = (0, 4),
                ["use"] = (1, 4),
                ["eu"] = (2, 4),
                ["tw"] = (3, 4),
                ["mt"] = (0, 5),
                ["id"] = (1, 5),
                ["hr"] = (2, 5),
                ["he"] = (3, 5),
                ["af"] = (4, 5),
                ["be"] = (5, 5),
                ["bg"] = (0, 6),
                ["cy"] = (1, 6),
                ["el"] = (2, 6),
                ["et"] = (3, 6),
                ["ph"] = (4, 6),
                ["gd"] = (5, 6),
                ["ga"] = (0, 7),
                ["hi"] = (1, 7),
                ["hy"] = (2, 7),
                ["is"] = (3, 7),
                ["lv"] = (4, 7),
                ["lt"] = (5, 7),
                ["lb"] = (0, 8),
                ["mk"] = (1, 8),
                ["sk"] = (2, 8),
                ["sl"] = (3, 8),
                ["nz"] = (4, 8),
                ["au"] = (5, 8),
                ["eo"] = (0, 9),
                ["tok"] = (1, 9),
                ["my"] = (2, 9),
                ["blank"] = (4, 4),
                ["unknown"] = (5, 4)
            };

        private static readonly string[] ImageSubpaths =
        {
            "build/html/images",
            "src/public/images",
            "vrcx/build/html/images",
            "vrcx/src/public/images",
            "resources/app.asar.unpacked/build/html/images",
            "app.asar.unpacked/build/html/images"
        };

        private static readonly string[] LocalizationSubpaths =
        {
            "build/html/assets/i18n",
            "src/localization",
            "vrcx/build/html/assets/i18n",
            "vrcx/src/localization",
            "resources/app.asar.unpacked/build/html/assets/i18n",
            "app.asar.unpacked/build/html/assets/i18n"
        };

        private readonly List<string> _imageRoots;
        private readonly List<string> _localizationRoots;
        private readonly Dictionary<string, SKBitmap> _images = new Dictionary<string, SKBitmap>(StringComparer.OrdinalIgnoreCase);
        private readonly HashSet<string> _missingImages = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        private readonly Dictionary<string, Dictionary<string, string>> _translations =
            new Dictionary<string, Dictionary<string, string>>(StringComparer.OrdinalIgnoreCase);
        private readonly HashSet<string> _missingTranslations = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        private bool _disposed;

        public VrOverlayAssets()
            : this(null, null)
        {
        }

        /// <summary>
        /// Uses <paramref name="imageRoots"/> / <paramref name="localizationRoots"/> when supplied (null discovers
        /// the repository or built asset directories).
        /// </summary>
        public VrOverlayAssets(IEnumerable<string> imageRoots, IEnumerable<string> localizationRoots = null)
        {
            _imageRoots = imageRoots == null ? Discover(ImageSubpaths) : ExistingRoots(imageRoots);
            _localizationRoots = localizationRoots == null ? Discover(LocalizationSubpaths) : ExistingRoots(localizationRoots);
        }

        public IReadOnlyList<string> ImageRoots => _imageRoots;

        public IReadOnlyList<string> LocalizationRoots => _localizationRoots;

        private static List<string> ExistingRoots(IEnumerable<string> roots)
        {
            var list = new List<string>();
            if (roots == null)
                return list;
            foreach (var root in roots)
            {
                if (!string.IsNullOrWhiteSpace(root) && Directory.Exists(root) && !list.Contains(root))
                    list.Add(root);
            }
            return list;
        }

        private static List<string> Discover(string[] subpaths)
        {
            var roots = new List<string>();

            void AddIfExists(string path)
            {
                if (string.IsNullOrWhiteSpace(path))
                    return;
                try
                {
                    path = Path.GetFullPath(path);
                }
                catch (Exception)
                {
                    return;
                }
                if (Directory.Exists(path) && !roots.Exists(r => string.Equals(r, path, StringComparison.OrdinalIgnoreCase)))
                    roots.Add(path);
            }

            AddIfExists(Environment.GetEnvironmentVariable(subpaths == ImageSubpaths
                ? "VRCX_VR_OVERLAY_IMAGES_DIR"
                : "VRCX_VR_OVERLAY_I18N_DIR"));

            var starts = new List<string> { AppContext.BaseDirectory, Environment.CurrentDirectory };
            foreach (var start in starts)
            {
                if (string.IsNullOrWhiteSpace(start))
                    continue;
                var dir = new DirectoryInfo(start);
                for (var depth = 0; dir != null && depth < 8; depth++, dir = dir.Parent)
                {
                    foreach (var subpath in subpaths)
                        AddIfExists(Path.Combine(dir.FullName, subpath));
                }
            }

            return roots;
        }

        /// <summary>Loads and caches an image relative to one of the image roots, or returns null when absent.</summary>
        public SKBitmap GetImage(string relativePath)
        {
            if (_disposed || string.IsNullOrWhiteSpace(relativePath))
                return null;
            relativePath = relativePath.Replace('\\', '/').TrimStart('/');
            if (_images.TryGetValue(relativePath, out var cached))
                return cached;
            if (_missingImages.Contains(relativePath))
                return null;

            foreach (var root in _imageRoots)
            {
                var fullPath = Path.Combine(root, relativePath);
                if (!File.Exists(fullPath))
                    continue;
                try
                {
                    var bitmap = SKBitmap.Decode(fullPath);
                    if (bitmap != null)
                    {
                        _images[relativePath] = bitmap;
                        return bitmap;
                    }
                }
                catch (Exception)
                {
                    // fall through: a corrupt asset should leave the text fallback working
                }
            }

            _missingImages.Add(relativePath);
            return null;
        }

        /// <summary>The icon file src/vr/Vr.vue selects for a VR device row.</summary>
        public static string GetDeviceIconPath(string kind, string status, string chargeState, string battery)
        {
            string prefix;
            switch (kind)
            {
                case "headset":
                    prefix = "headset_quest";
                    break;
                case "leftController":
                    prefix = "left_controller";
                    break;
                case "rightController":
                    prefix = "right_controller";
                    break;
                case "controller":
                    prefix = "controller";
                    break;
                case "tracker":
                    prefix = "tracker";
                    break;
                case "base":
                    prefix = "base";
                    break;
                default:
                    return null;
            }

            if (status != "connected")
                return $"vr/{prefix}_status_off.png";
            if (prefix == "base")
                return "vr/base_status_ready.png";
            if (chargeState == "charging")
                return $"vr/{prefix}_status_ready_charging.png";
            if (double.TryParse(battery, NumberStyles.Float, CultureInfo.InvariantCulture, out var percentage) && percentage < 20)
                return $"vr/{prefix}_status_ready_low.png";
            return $"vr/{prefix}_status_ready.png";
        }

        /// <summary>Draws the flag sprite cell for a VRChat region into <paramref name="dest"/>.</summary>
        public bool TryDrawRegionFlag(SKCanvas canvas, string region, SKRect dest)
        {
            var sprite = GetImage("flags.png");
            if (sprite == null)
                return false;
            var key = string.IsNullOrWhiteSpace(region) ? "us" : region.Trim().ToLowerInvariant();
            if (!RegionFlags.TryGetValue(key, out var cell))
                RegionFlags.TryGetValue("unknown", out cell);
            var src = new SKRect(
                cell.Col * FlagCellWidth,
                cell.Row * FlagCellHeight,
                (cell.Col + 1) * FlagCellWidth,
                (cell.Row + 1) * FlagCellHeight);
            using var paint = new SKPaint { Color = SKColors.White, IsAntialias = true };
            canvas.DrawBitmap(
                sprite,
                src,
                dest,
                new SKSamplingOptions(SKFilterMode.Linear, SKMipmapMode.None),
                paint);
            return true;
        }

        public bool HasRegionFlag(string region)
        {
            return GetImage("flags.png") != null;
        }

        /// <summary>Looks up a dotted key such as <c>vr.status.timer</c> in a language's localization JSON.</summary>
        public string Translate(string language, string key)
        {
            if (_disposed || string.IsNullOrWhiteSpace(key))
                return null;
            var map = LoadTranslations(language);
            return map != null && map.TryGetValue(key, out var value) ? value : null;
        }

        private Dictionary<string, string> LoadTranslations(string language)
        {
            var code = string.IsNullOrWhiteSpace(language) ? "en" : language.Trim();
            if (_translations.TryGetValue(code, out var cached))
                return cached;
            if (_missingTranslations.Contains(code))
                return null;

            var map = LoadLanguageFile(code);
            if (map == null && !code.Equals("en", StringComparison.OrdinalIgnoreCase))
                map = LoadLanguageFile("en");
            if (map == null)
            {
                _missingTranslations.Add(code);
                return null;
            }

            _translations[code] = map;
            return map;
        }

        private Dictionary<string, string> LoadLanguageFile(string code)
        {
            foreach (var root in _localizationRoots)
            {
                var path = Path.Combine(root, code + ".json");
                if (!File.Exists(path))
                    continue;
                try
                {
                    var token = JToken.Parse(File.ReadAllText(path));
                    var map = new Dictionary<string, string>(StringComparer.Ordinal);
                    Flatten(token, string.Empty, map);
                    return map;
                }
                catch (Exception)
                {
                    return null;
                }
            }

            return null;
        }

        private static void Flatten(JToken token, string prefix, Dictionary<string, string> map)
        {
            if (token is JObject obj)
            {
                foreach (var property in obj.Properties())
                {
                    var key = string.IsNullOrEmpty(prefix) ? property.Name : prefix + "." + property.Name;
                    Flatten(property.Value, key, map);
                }
            }
            else if (token is JValue value && value.Type == JTokenType.String)
            {
                map[prefix] = value.Value<string>();
            }
        }

        public void Dispose()
        {
            if (_disposed)
                return;
            _disposed = true;
            foreach (var bitmap in _images.Values)
                bitmap?.Dispose();
            _images.Clear();
        }
    }
}
