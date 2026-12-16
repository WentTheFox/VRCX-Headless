using System;
using System.Collections.Generic;
using SkiaSharp;

namespace VRCX.VrOverlay
{
    /// <summary>
    /// Vector renderer for the Lucide icons used by <c>src/vr/Vr.vue</c>. Shape geometry is ported from
    /// lucide-vue-next v1.0.0 (ISC License) so the native overlay can draw the same 20x20 feed icons without
    /// shipping the Vue packages.
    /// </summary>
    public static class VrLucideIcons
    {
        private readonly struct Shape
        {
            public readonly char Kind;
            public readonly SKPath Path;
            public readonly float A;
            public readonly float B;
            public readonly float C;
            public readonly float D;
            public readonly float E;
            public readonly bool Filled;

            private Shape(char kind, SKPath path, float a, float b, float c, float d, float e, bool filled)
            {
                Kind = kind;
                Path = path;
                A = a;
                B = b;
                C = c;
                D = d;
                E = e;
                Filled = filled;
            }

            public static Shape PathShape(string data) => new Shape('p', SKPath.ParseSvgPathData(data), 0f, 0f, 0f, 0f, 0f, false);

            public static Shape Circle(float cx, float cy, float r, bool filled = false) =>
                new Shape('c', null, cx, cy, r, 0f, 0f, filled);

            public static Shape Rect(float x, float y, float width, float height, float rx) =>
                new Shape('r', null, x, y, width, height, rx, false);

            public static Shape Line(float x1, float y1, float x2, float y2) =>
                new Shape('l', null, x1, y1, x2, y2, 0f, false);
        }

        private static readonly Dictionary<string, Shape[]> Icons = new Dictionary<string, Shape[]>(StringComparer.Ordinal)
        {
            ["AlertTriangle"] = new[] { Shape.PathShape("m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"), Shape.PathShape("M12 9v4"), Shape.PathShape("M12 17h.01") },
            ["ArrowRight"] = new[] { Shape.PathShape("M5 12h14"), Shape.PathShape("m12 5 7 7-7 7") },
            ["Ban"] = new[] { Shape.Circle(12f, 12f, 10f), Shape.PathShape("M4.929 4.929 19.07 19.071") },
            ["CalendarCheck"] = new[] { Shape.PathShape("M8 2v4"), Shape.PathShape("M16 2v4"), Shape.Rect(3f, 4f, 18f, 18f, 2f), Shape.PathShape("M3 10h18"), Shape.PathShape("m9 16 2 2 4-4") },
            ["CalendarPlus"] = new[] { Shape.PathShape("M16 19h6"), Shape.PathShape("M16 2v4"), Shape.PathShape("M19 16v6"), Shape.PathShape("M21 12.598V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h8.5"), Shape.PathShape("M3 10h18"), Shape.PathShape("M8 2v4") },
            ["Check"] = new[] { Shape.PathShape("M20 6 9 17l-5-5") },
            ["Circle"] = new[] { Shape.Circle(12f, 12f, 10f) },
            ["Clock"] = new[] { Shape.Circle(12f, 12f, 10f), Shape.PathShape("M12 6v6l4 2") },
            ["Download"] = new[] { Shape.PathShape("M12 15V3"), Shape.PathShape("M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"), Shape.PathShape("m7 10 5 5 5-5") },
            ["Footprints"] = new[] { Shape.PathShape("M4 16v-2.38C4 11.5 2.97 10.5 3 8c.03-2.72 1.49-6 4.5-6C9.37 2 10 3.8 10 5.5c0 3.11-2 5.66-2 8.68V16a2 2 0 1 1-4 0Z"), Shape.PathShape("M20 20v-2.38c0-2.12 1.03-3.12 1-5.62-.03-2.72-1.49-6-4.5-6C14.63 6 14 7.8 14 9.5c0 3.11 2 5.66 2 8.68V20a2 2 0 1 0 4 0Z"), Shape.PathShape("M16 17h4"), Shape.PathShape("M4 13h4") },
            ["GraduationCap"] = new[] { Shape.PathShape("M21.42 10.922a1 1 0 0 0-.019-1.838L12.83 5.18a2 2 0 0 0-1.66 0L2.6 9.08a1 1 0 0 0 0 1.832l8.57 3.908a2 2 0 0 0 1.66 0z"), Shape.PathShape("M22 10v6"), Shape.PathShape("M6 12.5V16a6 3 0 0 0 12 0v-3.5") },
            ["Heart"] = new[] { Shape.PathShape("M2 9.5a5.5 5.5 0 0 1 9.591-3.676.56.56 0 0 0 .818 0A5.49 5.49 0 0 1 22 9.5c0 2.29-1.5 4-3 5.5l-5.492 5.313a2 2 0 0 1-3 .019L5 15c-1.5-1.5-3-3.2-3-5.5") },
            ["HeartHandshake"] = new[] { Shape.PathShape("M19.414 14.414C21 12.828 22 11.5 22 9.5a5.5 5.5 0 0 0-9.591-3.676.6.6 0 0 1-.818.001A5.5 5.5 0 0 0 2 9.5c0 2.3 1.5 4 3 5.5l5.535 5.362a2 2 0 0 0 2.879.052 2.12 2.12 0 0 0-.004-3 2.124 2.124 0 1 0 3-3 2.124 2.124 0 0 0 3.004 0 2 2 0 0 0 0-2.828l-1.881-1.882a2.41 2.41 0 0 0-3.409 0l-1.71 1.71a2 2 0 0 1-2.828 0 2 2 0 0 1 0-2.828l2.823-2.762") },
            ["HeartPlus"] = new[] { Shape.PathShape("m14.479 19.374-.971.939a2 2 0 0 1-3 .019L5 15c-1.5-1.5-3-3.2-3-5.5a5.5 5.5 0 0 1 9.591-3.676.56.56 0 0 0 .818 0A5.49 5.49 0 0 1 22 9.5a5.2 5.2 0 0 1-.219 1.49"), Shape.PathShape("M15 15h6"), Shape.PathShape("M18 12v6") },
            ["Info"] = new[] { Shape.Circle(12f, 12f, 10f), Shape.PathShape("M12 16v-4"), Shape.PathShape("M12 8h.01") },
            ["Loader2"] = new[] { Shape.PathShape("M21 12a9 9 0 1 1-6.219-8.56") },
            ["Megaphone"] = new[] { Shape.PathShape("M11 6a13 13 0 0 0 8.4-2.8A1 1 0 0 1 21 4v12a1 1 0 0 1-1.6.8A13 13 0 0 0 11 14H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2z"), Shape.PathShape("M6 14a12 12 0 0 0 2.4 7.2 2 2 0 0 0 3.2-2.4A8 8 0 0 1 10 14"), Shape.PathShape("M8 6v8") },
            ["MessageSquare"] = new[] { Shape.PathShape("M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z") },
            ["Music"] = new[] { Shape.PathShape("M9 18V5l12-2v13"), Shape.Circle(6f, 18f, 3f), Shape.Circle(18f, 16f, 3f) },
            ["NotebookPen"] = new[] { Shape.PathShape("M13.4 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7.4"), Shape.PathShape("M2 6h4"), Shape.PathShape("M2 10h4"), Shape.PathShape("M2 14h4"), Shape.PathShape("M2 18h4"), Shape.PathShape("M21.378 5.626a1 1 0 1 0-3.004-3.004l-5.01 5.012a2 2 0 0 0-.506.854l-.837 2.87a.5.5 0 0 0 .62.62l2.87-.837a2 2 0 0 0 .854-.506z") },
            ["Pencil"] = new[] { Shape.PathShape("M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"), Shape.PathShape("m15 5 4 4") },
            ["Play"] = new[] { Shape.PathShape("M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z") },
            ["Send"] = new[] { Shape.PathShape("M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z"), Shape.PathShape("m21.854 2.147-10.94 10.939") },
            ["Tag"] = new[] { Shape.PathShape("M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z"), Shape.Circle(7.5f, 7.5f, 0.5f, true) },
            ["ThumbsDown"] = new[] { Shape.PathShape("M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z"), Shape.PathShape("M17 14V2") },
            ["TvMinimalPlay"] = new[] { Shape.PathShape("M15.033 9.44a.647.647 0 0 1 0 1.12l-4.065 2.352a.645.645 0 0 1-.968-.56V7.648a.645.645 0 0 1 .967-.56z"), Shape.PathShape("M7 21h10"), Shape.Rect(2f, 3f, 20f, 14f, 2f) },
            ["Volume2"] = new[] { Shape.PathShape("M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z"), Shape.PathShape("M16 9a5 5 0 0 1 0 6"), Shape.PathShape("M19.364 18.364a9 9 0 0 0 0-12.728") },
            ["VolumeX"] = new[] { Shape.PathShape("M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z"), Shape.Line(22f, 9f, 16f, 15f), Shape.Line(16f, 9f, 22f, 15f) },
            ["X"] = new[] { Shape.PathShape("M18 6 6 18"), Shape.PathShape("m6 6 12 12") },
            ["XCircle"] = new[] { Shape.Circle(12f, 12f, 10f), Shape.PathShape("m15 9-6 6"), Shape.PathShape("m9 9 6 6") },
        };

        /// <summary>Draws a 24x24 Lucide icon inside the size x size square whose top-left corner is (x, y).</summary>
        public static bool Draw(SKCanvas canvas, string name, float x, float y, float size, SKColor color, float rotationDegrees = 0f)
        {
            if (canvas == null || string.IsNullOrEmpty(name) || !Icons.TryGetValue(name, out var shapes))
                return false;
            canvas.Save();
            canvas.Translate(x + size / 2f, y + size / 2f);
            if (rotationDegrees != 0f)
                canvas.RotateDegrees(rotationDegrees);
            canvas.Translate(-size / 2f, -size / 2f);
            canvas.Scale(size / 24f);
            using var paint = new SKPaint
            {
                Color = color,
                IsAntialias = true,
                Style = SKPaintStyle.Stroke,
                StrokeWidth = 2f,
                StrokeCap = SKStrokeCap.Round,
                StrokeJoin = SKStrokeJoin.Round
            };
            foreach (var shape in shapes)
            {
                switch (shape.Kind)
                {
                    case 'p':
                        canvas.DrawPath(shape.Path, paint);
                        break;
                    case 'c':
                        if (shape.Filled)
                        {
                            paint.Style = SKPaintStyle.StrokeAndFill;
                            canvas.DrawCircle(shape.A, shape.B, shape.C, paint);
                            paint.Style = SKPaintStyle.Stroke;
                        }
                        else
                        {
                            canvas.DrawCircle(shape.A, shape.B, shape.C, paint);
                        }
                        break;
                    case 'r':
                        if (shape.E > 0f)
                            canvas.DrawRoundRect(new SKRect(shape.A, shape.B, shape.A + shape.C, shape.B + shape.D), shape.E, shape.E, paint);
                        else
                            canvas.DrawRect(new SKRect(shape.A, shape.B, shape.A + shape.C, shape.B + shape.D), paint);
                        break;
                    case 'l':
                        canvas.DrawLine(shape.A, shape.B, shape.C, shape.D, paint);
                        break;
                }
            }
            canvas.Restore();
            return true;
        }
    }
}
