using System.IO;

namespace VRCX
{
    /// <summary>
    /// Fork-only (CLAUDE.md §5). Where VRChat puts its pictures when config.json has no
    /// <c>picture_output_folder</c>, kept as a pure function so tests can check both hosts.
    /// </summary>
    public static class VrcDefaultPaths
    {
        /// <summary>
        /// Native Windows: <c>&lt;My Pictures&gt;\VRChat</c>, as the CefSharp client had it.
        /// Linux: the Pictures folder inside VRChat's Proton/Wine prefix. On Windows there is no
        /// prefix (<c>_vrcPrefixPath</c> is null), and joining the Wine path onto null gave a
        /// relative <c>drive_c/users/steamuser/Pictures/VRChat</c>, so prints, stickers and emoji
        /// were saved under whatever the client's working directory was.
        /// </summary>
        private static string DefaultPicturesFallback()
        {
            return Path.Join(System.Environment.GetFolderPath(System.Environment.SpecialFolder.UserProfile), "Pictures");
        }

        public static string DefaultPhotosPath(bool isWindows, string myPicturesFolder, string vrcPrefixPath)
        {
            // GetFolderPath returns "" when the profile has no Pictures folder; that would give a relative path again
            return isWindows
                ? Path.Join(string.IsNullOrEmpty(myPicturesFolder) ? DefaultPicturesFallback() : myPicturesFolder, "VRChat")
                : Path.Join(vrcPrefixPath, "drive_c/users/steamuser/Pictures/VRChat");
        }
    }
}
