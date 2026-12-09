namespace VRCX
{
    /// <summary>
    /// Stands in for the app's Program class so LogWatcher.cs can be compiled on its own: Init() asks it for the
    /// VRChat log directory, which is the only thing LogWatcher needs from outside its own file.
    /// </summary>
    public static class Program
    {
        public static StubAppApi AppApiInstance { get; } = new();
    }

    public sealed class StubAppApi
    {
        public string LogDirectory;

        public string GetVRChatAppDataLocation() => LogDirectory;
    }
}
