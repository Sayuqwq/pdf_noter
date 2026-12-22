"""Rolling Chromium flight recorder for the owned Windows reading window."""
import base64
import codecs
from collections import Counter
import json
import os
from pathlib import Path
import queue
import re
import threading
import time


# Keep only numeric timings for known graphics operations. Trace arguments can
# include local URLs and shader text and must never be copied to the report.
STAGES = {
    "BeginImplFrameToSendBeginMainFrame": "impl",
    "ProxyMain::BeginMainFrame": "main",
    "LayerTreeHostImpl::DrawLayers": "draw",
    "SubmitCompositorFrame": "submit",
    "DirectRenderer::DrawFrame": "display",
    "SkiaRenderer::DrawFrame": "skiaDisplay",
    "DirectRenderer::DrawFrame ProcessForOverlays": "overlays",
    "DirectRenderer::DrawRenderPass": "renderPass",
    "SkiaRenderer::BeginDrawingFrame": "beginSkia",
    "SkiaRenderer::FinishDrawingFrame": "finishSkia",
    "SkiaRenderer::SwapBuffers": "swapSkia",
    "SkiaOutputSurfaceImpl::FlushGpuTasks": "flushGpuTasks",
    "SkiaOutputSurfaceImplOnGpu::BeginAccessImages": "accessImages",
    "SkiaOutputSurfaceImplOnGpu::EndAccessImages": "releaseImages",
    "SkiaOutputSurfaceImplOnGpu::FinishPaintCurrentFrame": "gpuPaint",
    "LayerTreeHost::WaitForCommitCompletion": "waitCommit",
    "CommandBufferProxyImpl::WaitForGetOffset": "waitOffset",
    "ImplementationBase::WaitForCmd": "waitCmd",
    "GpuChannelHost::VerifyFlush": "verifyFlush",
    "SyncToken::Wait": "waitToken",
    "SoftwareRenderer::BeginDrawingFrame": "beginSoftware",
    "SoftwareRenderer::FinishDrawingFrame": "finishSoftware",
    "SoftwareOutputDeviceWinProxy::Draw": "drawSoftware",
    "LayeredWindowUpdaterImpl::Draw": "drawWindow",
    "GPUTask": "gpu",
    "SkiaOutputSurfaceImplOnGpu::SwapBuffers": "swapGpu",
    "SoftwareRenderer::SwapBuffers": "swapSoftware",
    "SkiaOutputDeviceDawnD3D11BltMode::Present1": "present",
    "DXGIVSyncProviderWin::WaitForVSync": "vSync",
    "Scheduler::BeginImplFrame": "implFrame",
    "Display::DrawAndSwap": "drawAndSwap",
    "DisplayScheduler::DrawAndSwap": "scheduleSwap",
    "ProxyImpl::ScheduledActionSendBeginMainFrame": "sendMain",
    "WidgetBaseInputHandler::OnHandleInputEvent": "input",
    "EventDispatch": "dispatch",
    "HitTest": "hitTest",
    "UpdateLayoutTree": "style",
    "Layout": "layout",
    "Paint": "paint",
    "FunctionCall": "callback",
    "RunMicrotasks": "microtasks",
    "TimerFire": "timer",
    "FireAnimationFrame": "animation",
    "GraphiteSharedContext::ForceSubmit": "forceSubmit",
    "gpu_info_collector::CollectDawnInfo": "dawnInfo",
    "DawnSharedContext::FlushD3D11Commands": "flushD3D11",
    "NativeViewGLSurfaceEGL:PostSubBuffer": "postSubBuffer",
    "GLSurfaceEGL::SwapBuffers": "swapEGL",
    "DirectCompositionSurfaceWin::SwapBuffers": "swapDComp",
    "DCLayerTree::CommitAndClearPendingOverlays": "commitOverlays",
}


def _event(instance, recovered=False):
    import _overlapped
    prefix = "Local\\PDFNoter-frame-" + ("recovered-" if recovered else "")
    return _overlapped.CreateEvent(None, False, False, prefix + instance)


def signal_stall(instance, recovered=False):
    import _overlapped
    import _winapi
    handle = _event(instance, recovered)
    try:
        _overlapped.SetEvent(handle)
    finally:
        _winapi.CloseHandle(handle)


def trace_events(read):
    """Iterate the traceEvents array without retaining an entire browser trace."""
    decoder = json.JSONDecoder()
    buffer = ""
    started = False
    while True:
        chunk = read()
        buffer += chunk
        if not started:
            header = re.search(r'"traceEvents"\s*:\s*\[', buffer)
            if header:
                buffer = buffer[header.end():]
                started = True
        while started:
            buffer = buffer.lstrip(" \r\t\n,")
            if buffer.startswith("]"):
                return
            try:
                event, end = decoder.raw_decode(buffer)
            except ValueError:
                break
            yield event
            buffer = buffer[end:]
        if not chunk or len(buffer) > 1024 * 1024:
            raise ValueError("Incomplete graphics trace")


MARKER = re.compile(r"pdfnoter-frame-([0-9]{13})-([0-9]{1,13})-([0-9]{13})\Z")
THREAD_NAMES = {"CrGpuMain", "CrRendererMain", "Compositor", "VizCompositorThread",
                "CompositorGpuThread", "CrBrowserMain"}
TRACE_CONFIG = {"recordMode": "recordContinuously", "traceBufferSizeInKb": 16384,
                "excludedCategories": ["*"],
                "includedCategories": ["cc", "viz", "gpu", "input", "devtools.timeline", "blink.user_timing"]}


def summarize(events, trigger_at=None, sealed_at=None):
    threads, stacks, spans, anchors = {}, {}, [], []
    for event in events:
        name, phase = event.get("name", ""), event.get("ph")
        thread = "%s/%s" % (event.get("pid"), event.get("tid"))
        if name == "thread_name":
            label = event.get("args", {}).get("name")
            if label in THREAD_NAMES:
                threads[thread] = label
            continue
        ts = event.get("ts")
        if not isinstance(ts, (int, float)):
            continue
        if name.startswith("pdfnoter-frame-"):
            match = MARKER.fullmatch(name)
            if match:
                start, end, wall = map(int, match.groups())
                if start <= wall and (end == 0 or start <= end <= wall + 8):
                    anchors.append((start, end, wall, ts, event.get("pid")))
            continue
        stage = STAGES.get(name)
        if phase == "B":
            stacks.setdefault(thread, []).append((stage, ts, event.get("tts")))
        elif phase == "E":
            stack = stacks.get(thread)
            if stack:
                stage, begin, cpu_start = stack.pop()
                if stage:
                    cpu_end = event.get("tts")
                    cpu = cpu_end - cpu_start if cpu_start is not None and cpu_end is not None else None
                    spans.append((begin, max(0, ts - begin), thread, stage, cpu))
        elif stage and phase in ("X", "I", "b", "s", "i"):
            spans.append((ts, event.get("dur", 0), thread, stage, event.get("tdur")))

    # The renderer mark gives an epoch correspondence in the same trace as
    # the input, even after system sleep or a wall clock adjustment.
    if trigger_at is not None:
        anchors = [a for a in anchors if a[0] <= trigger_at + 1500 and a[2] >= trigger_at - 3000]
    anchor = max(anchors, key=lambda a: (bool(a[1]), a[1] - a[0], -a[0]), default=None)
    report = {"threads": threads}
    if trigger_at is not None and anchor is None:
        return dict(report, incomplete="missing incident clock marker")
    if anchor:
        start, end, wall, ts, pid = anchor
        origin = ts - (wall - start) * 1000
        duration = (end or wall) - start
        report["incident"] = {"startAt": start, "observedThrough": end or wall, "recovered": bool(end),
                              "rendererPid": pid, "durationMs": duration}
        if not end and sealed_at:
            duration = max(duration, sealed_at - start)
        window_end = origin + duration * 1000
        if spans:
            report["firstRetainedStageMs"] = round((min(s[0] for s in spans) - origin) / 1000, 1)
        other_renderers = {t.split("/")[0] for t, label in threads.items() if label == "CrRendererMain"
                           and t.split("/")[0] != str(pid)}
        spans = [s for s in spans if s[0] + s[1] >= origin - 2000000 and s[0] <= window_end + 1500000
                 and s[2].split("/")[0] not in other_renderers]
    else:
        origin = 0

    buckets, longest, overlaps, progress = {}, {}, {}, {}
    for ts, us, thread, stage, cpu in spans:
        slot = int((ts - origin) // 500000)
        buckets.setdefault(slot, {}).setdefault(thread, Counter())[stage] += 1
        ms = round(us / 1000, 1)
        if ms > longest.get(stage, {}).get("ms", 0):
            longest[stage] = {"ms": ms, "slot": slot, "thread": thread}
        if anchor:
            where = round((ts - origin) / 1000, 1)
            timings = progress.setdefault(stage, {})
            if where < 0:
                timings["lastStartBeforeInputMs"] = max(where, timings.get("lastStartBeforeInputMs", where))
            else:
                timings["firstStartAfterInputMs"] = min(where, timings.get("firstStartAfterInputMs", where))
                if where >= duration:
                    timings["firstStartAfterWaitMs"] = min(where, timings.get("firstStartAfterWaitMs", where))
            overlap = round((min(ts + us, window_end) - max(ts, origin)) / 1000, 1)
            key = (thread, stage)
            if overlap > 0 and overlap > overlaps.get(key, {}).get("overlapMs", 0):
                overlaps[key] = {"stage": stage, "thread": thread, "startMs": round((ts-origin)/1000, 1),
                                 "durationMs": ms, "overlapMs": overlap}
                # CPU time covers the full call, not just the intersection.
                # Missing thread clocks must not be reported as zero work.
                if isinstance(cpu, (int, float)) and cpu >= 0:
                    overlaps[key]["threadCpuMs"] = round(cpu / 1000, 1)
    if anchor:
        report["stageProgress"] = progress
        report["overlappingStages"] = sorted(overlaps.values(), key=lambda s: -s["overlapMs"])
        report["stageNames"] = {code: name for name, code in STAGES.items()}
    return dict(report, halfSecondBuckets=buckets, longest=longest)


def wall_ms():
    return time.time_ns() // 1000000


class BrowserFrameProbe:
    def __init__(self, connection, directory, instance):
        self.connection = connection
        self.directory = Path(directory)
        self.handles = [_event(instance), _event(instance, recovered=True)]
        self.stopped = threading.Event()
        self.complete = queue.Queue(maxsize=1)
        self.session = None
        self.phase = "attach"
        self.thread = threading.Thread(target=self._run, daemon=True, name="browser-frame-probe")

    def event(self, message):
        if (self.session and message.get("sessionId") == self.session
                and message.get("method") == "Tracing.tracingComplete"):
            try:
                self.complete.put_nowait(message.get("params", {}))
            except queue.Full:
                pass

    def _command(self, method, params=None, timeout=10):
        self.phase = method
        return self.connection.command(method, params, self.session, timeout=timeout)

    def _write(self, filename, report, rotate=False):
        self.directory.mkdir(parents=True, exist_ok=True)
        path = self.directory / filename
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(report, separators=(",", ":")), encoding="utf-8")
        if rotate and path.exists():
            path.replace(path.with_suffix(".previous.json"))
        tmp.replace(path)

    def _status(self, state, **fields):
        try:
            self._write("browser-frame-status.json", dict(state=state, at=wall_ms(), ownerPid=os.getpid(), **fields))
        except OSError:
            pass

    def _arm(self):
        self._command("Tracing.start", {"transferMode": "ReturnAsStream", "streamFormat": "json",
                                        "traceConfig": TRACE_CONFIG}, timeout=20)
        armed = wall_ms()
        self._status("armed", armedAt=armed)
        return armed

    def _wait(self, handles, seconds=None):
        import _winapi
        deadline = None if seconds is None else time.monotonic() + seconds
        while not self.stopped.is_set():
            ms = 500 if deadline is None else min(500, max(0, int((deadline-time.monotonic())*1000)))
            result = _winapi.WaitForMultipleObjects(handles, False, ms)
            if _winapi.WAIT_OBJECT_0 <= result < _winapi.WAIT_OBJECT_0 + len(handles):
                return result - _winapi.WAIT_OBJECT_0
            if ms == 0:
                break
        return None

    def _read_report(self, finished, trigger, sealed):
        handle = finished["stream"]
        size = 0
        decoder = codecs.getincrementaldecoder("utf-8")()
        def read():
            nonlocal size
            result = self._command("IO.read", {"handle": handle, "size": 131072})
            data = result["data"]
            size += len(data)
            if size > 128 * 1024 * 1024:
                raise ValueError("Oversized graphics trace")
            raw = base64.b64decode(data) if result.get("base64Encoded") else data.encode("utf-8")
            return decoder.decode(raw, final=result.get("eof", False))
        try:
            report = summarize(trace_events(read), trigger, sealed)
        finally:
            self._command("IO.close", {"handle": handle})
        report["bufferLost"] = bool(finished.get("dataLossOccurred"))
        try:
            gpu = self._command("SystemInfo.getInfo", timeout=3)["gpu"]
            report["glRenderer"] = gpu.get("auxAttributes", {}).get("glRenderer", "")[:256]
            features = gpu.get("featureStatus", {})
            report["graphics"] = {k: features[k] for k in
                                  ("gpu_compositing", "skia_graphite", "rasterization", "2d_canvas", "trees_in_viz")
                                  if isinstance(features.get(k), str)}
            report["adapterSampleAt"] = wall_ms()
        except (RuntimeError, KeyError):
            report["adapterUnavailable"] = True
        return report

    def _monitor(self):
        self.phase = "attach"
        self.session = self.connection.command("Target.attachToBrowserTarget", timeout=5)["sessionId"]
        armed = self._arm()
        while not self.stopped.is_set():
            signal = self._wait(self.handles)
            if signal is None:
                return
            trigger = wall_ms()
            self._status("collecting", armedAt=armed, triggeredAt=trigger)
            if signal == 0:
                self._wait(self.handles[1:], seconds=16)
            if self.stopped.wait(.6):
                return
            # Preserve the first signal of the next recording; only coalesce
            # queued duplicates while this buffer still covers them.
            for handle in self.handles:
                self._wait([handle], seconds=0)
            self._command("Tracing.end", timeout=25)
            self.phase = "finalize"
            finished = self.complete.get(timeout=30)
            previous_arm = armed
            sealed = wall_ms()
            try:
                armed = self._arm()
            except RuntimeError:
                armed = None
            # The stream belongs to the sealed trace. Re-arm first so parsing
            # and adapter identification leave no long gap between recordings.
            report = self._read_report(finished, trigger, sealed)
            report.update(armedAt=previous_arm, triggeredAt=trigger, sealedAt=sealed, savedAt=wall_ms())
            filename = "browser-frames.incomplete.json" if "incomplete" in report else "browser-frames.json"
            self._write(filename, report, rotate="incomplete" not in report)
            if report.get("incident", {}).get("durationMs", 0) >= 8000:
                self._write("browser-frames.severe.json", report)
            if armed is None:
                self.phase = "Tracing.start"
                raise RuntimeError("Could not re-arm tracing")

    def _run(self):
        import _winapi
        try:
            while not self.stopped.is_set():
                try:
                    self._monitor()
                except (RuntimeError, OSError, ValueError, KeyError, queue.Empty) as error:
                    if not self.stopped.is_set():
                        self._status("retrying", failedAt=self.phase, error=type(error).__name__)
                finally:
                    session, self.session = self.session, None
                    if session:
                        try:
                            self.connection.command("Target.detachFromTarget", {"sessionId": session}, timeout=2)
                        except RuntimeError:
                            pass
                    while not self.complete.empty():
                        self.complete.get_nowait()
                self.stopped.wait(2)
        finally:
            for handle in self.handles:
                _winapi.CloseHandle(handle)

    def close(self):
        self.stopped.set()
