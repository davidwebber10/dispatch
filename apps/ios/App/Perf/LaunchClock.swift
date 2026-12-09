import Foundation

#if DEBUG
/// The time from the start of the process to the first frame of the transcript with rows (Task 35, `-perf 1`).
/// The start is the kernel's start time of the process (`sysctl` with `KERN_PROC_PID`, `p_starttime`), so the
/// time before `main` (the load of the libraries) counts too.
enum LaunchClock {
    /// The milliseconds since the process started, or nil when the kernel does not say.
    static func msSinceProcessStart() -> Double? {
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
        guard sysctl(&mib, u_int(mib.count), &info, &size, nil, 0) == 0, size > 0 else { return nil }
        let start = info.kp_proc.p_un.__p_starttime
        var now = timeval()
        gettimeofday(&now, nil)
        let seconds = Double(now.tv_sec - start.tv_sec) + Double(now.tv_usec - start.tv_usec) / 1_000_000
        return seconds * 1000
    }

    /// With `-perf 1`: a line `perf-mark <name> <ms since the process started>` on the standard output (numbers and fixed
    /// names only), for the launch's timeline (`xcrun simctl launch --console-pty`).
    @MainActor static func mark(_ name: StaticString) {
        guard PerfOverlay.isOn, let ms = msSinceProcessStart() else { return }
        print("perf-mark \(name) \(Int(ms.rounded()))")
        if name.description == "model-init", appInitMs == nil { appInitMs = Int(ms.rounded()) }
    }

    /// The time of the app's first code (`AppModel.init`, in the init of `DispatchApp`): the part of the launch before it is
    /// the system's (the load of the libraries, and in a UI test the test's own libraries).
    @MainActor private(set) static var appInitMs: Int?
}
#endif
