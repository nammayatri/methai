"""Benchmark the chat models through the running service, the same way the app calls it: 9 ride
situations on a small fake app, step by step.

    python3 bench/run.py --models <model>,<model> [--repeat 2]

Env: VAS_URL (default http://127.0.0.1:8790), TOKEN (sent as the `token` header; run the service
with AUTH_MODE=off, or give a real rider token). Results: bench/out/<time>/report.md + results.json.
"""
import json
import os
import re
import statistics
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).parent
URL = os.environ.get("VAS_URL", "http://127.0.0.1:8790").rstrip("/")
TOKEN = os.environ.get("TOKEN", "dev")


def post(path, body, timeout=180):
    req = urllib.request.Request(f"{URL}{path}", json.dumps(body).encode(), {"Content-Type": "application/json", "token": TOKEN})
    t = time.time()
    try:
        res = urllib.request.urlopen(req, timeout=timeout)
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode(errors="replace"), (time.time() - t) * 1000
    except Exception as e:  # noqa: BLE001 - report any failure as a result
        return 0, str(e), (time.time() - t) * 1000
    return res.status, res.read().decode(errors="replace"), (time.time() - t) * 1000


def pct(values, p):
    if not values:
        return 0
    s = sorted(values)
    return s[min(len(s) - 1, int(round(p / 100 * (len(s) - 1))))]


# ---------------------------------------------------------------- agent step (a small fake app)

def screen(name, texts=(), elements=(), loading=False):
    lines = [f"Screen: {name}"]
    if loading:
        lines.append("(Still loading: a spinner is showing. Call wait_for_screen before relying on what is listed.)")
    if texts:
        lines += ["Visible text:"] + [f"- {t}" for t in texts]
    if elements:
        lines.append("Interactive elements (refer to them by the id in brackets):")
        for el_id, kind, label, extra in elements:
            lines.append(f"- [{el_id}] {kind} {json.dumps(label, ensure_ascii=False)}{extra}")
    else:
        lines.append("No interactive elements on screen.")
    return "\n".join(lines)


def b(el_id, label):
    return (el_id, "button", label, "")


FARES = [("est_auto", "Auto ₹223 · 3 min"), ("est_cab", "Meter Cab ₹38 · 5 min"), ("est_sedan", "Sedan Premium ₹278 · 7 min")]


class FakeApp:
    """Screens of the rider app as text (the shape the app's screen reader produces) and how each
    action changes them. Unknown elements are an error, as in the app."""

    def __init__(self, start):
        self.state, self.typed, self.chosen, self.actions, self.last_said = start, "", None, [], ""

    def describe(self):
        s = self.state
        if s == "home":
            return screen("homeTab_homeScreen (Home stage)", ["Good evening", "Recent trips"], [
                b("btn_where", "Where would you like to go?"), b("chip_home", "Home"), b("chip_work", "Work"),
                b("tile_rentals", "Hourly Rentals"), b("tab_services", "Services"), b("tab_profile", "Profile")])
        if s == "search":
            els = [("in_pickup", "text input", "Starting from?", ' value="Current Location"'),
                   ("in_dest", "text input", "Where are you going?", f" value={json.dumps(self.typed)}"), b("btn_map", "Map"), b("btn_back", "Back")]
            if self.typed:
                t = self.typed.title()
                els += [b("sug_1", f"{t} Bus Station, Kempegowda, Bengaluru"), b("sug_2", f"{t} Theatre, Gandhi Nagar"), b("sug_3", f"{t} Metro Station")]
            return screen("homeTab_homeScreen (Search stage)", [], els)
        if s == "pickup":
            return screen("homeTab_homeScreen (ConfirmPickup stage)", ["Confirm your pickup"], [b("btn_confirm", "Confirm Location"), b("btn_back", "Back")])
        if s == "loading":
            return screen("homeTab_homeScreen (ChooseRide stage)", [], [], loading=True)
        if s == "choose":
            texts = ["Choose a ride", "Cash"] + ([f"Selected: {self.chosen}"] if self.chosen else [])
            return screen("homeTab_homeScreen (ChooseRide stage)", texts, [b(i, label) for i, label in FARES] + [b("btn_book", "Book Ride"), b("btn_back", "Back")])
        if s in ("booked", "boost_popup"):
            texts = ["Looking for a driver", "Ride Fare", "₹38"] + (["Try Boosted Search?", "We are close to finding a driver. Most people get a ride with a boosted search."] if s == "boost_popup" else [])
            els = [b("btn_20", "₹ 20 😊"), b("btn_30", "₹ 30 😄"), b("btn_boost", "Boost Search @ ₹38"), b("btn_cancel_search", "Cancel search"), b("tab_profile", "Profile")]
            if s == "boost_popup":
                els += [b("modal_backdrop", "Close modal"), b("cancel_search_popup_primary", "Boost Search"), b("cancel_search_popup_secondary", "Cancel Anyway")]
            return screen("homeTab_homeScreen (LookingForRides stage)", texts, els)
        if s in ("tracking", "calling"):
            texts = ["Your driver Ravi is arriving in 4 min", "KA 01 AB 1234 · Auto", "OTP 4821"] + (["Calling Ravi…"] if s == "calling" else [])
            return screen("taxiRideTracking", texts, [b("btn_call", "Call Driver"), b("btn_chat", "Chat"), b("btn_share", "Share Ride"), b("btn_cancel_trip", "Cancel Trip"), b("btn_sos", "SOS")])
        if s == "cancel_confirm":
            return screen("taxiRideTracking", ["Are you sure you want to cancel this ride?", "No cancellation fee"], [b("btn_cancel_ride", "Cancel Ride"), b("btn_keep", "Keep Ride")])
        if s == "cancel_reason":
            return screen("cancelReasonScreen", ["Why are you cancelling?"], [
                b("r_wait", "Driver is taking too long"), b("r_plans", "Changed my plans"), b("r_driver", "Driver asked me to cancel"), b("r_other", "Other"), b("btn_submit", "Submit")])
        if s == "cancelled":
            return screen("homeTab_homeScreen (Home stage)", ["Ride cancelled", "Good evening"], [b("btn_where", "Where would you like to go?"), b("tab_profile", "Profile")])
        return screen(s)

    def element_ids(self):
        return set(re.findall(r"^- \[([^\]]+)\]", self.describe(), re.M))

    def act(self, name, args):
        el = args.get("element_id")
        self.actions.append((name, el, args.get("text")))
        if name == "wait_for_screen":
            if self.state == "loading":
                self.state = "choose"
            return "Screen updated (1.2s)." if self.state == "choose" else "Nothing is loading; the screen is ready."
        if name == "scroll":
            return "Scrolled; nothing more below."
        if el not in self.element_ids():
            return f'No element "{el}" on screen.'
        s = self.state
        if name == "type_text" and el == "in_dest":
            self.typed = args.get("text", "")
        elif name == "press_element":
            nxt = {("home", "btn_where"): "search", ("search", "sug_1"): "pickup", ("search", "sug_2"): "pickup", ("search", "sug_3"): "pickup",
                   ("pickup", "btn_confirm"): "loading", ("tracking", "btn_call"): "calling", ("tracking", "btn_cancel_trip"): "cancel_confirm",
                   ("calling", "btn_cancel_trip"): "cancel_confirm", ("cancel_confirm", "btn_cancel_ride"): "cancel_reason",
                   ("cancel_reason", "btn_submit"): "cancelled", ("booked", "btn_cancel_search"): "boost_popup",
                   ("boost_popup", "cancel_search_popup_secondary"): "cancelled", ("boost_popup", "modal_backdrop"): "booked"}.get((s, el))
            if s == "choose" and el.startswith("est_"):
                self.chosen = dict(FARES)[el].split(" ₹")[0]
            elif s == "choose" and el == "btn_book":
                # Like the app (confirmReply.ts): Book only after the rider said yes.
                if not re.search(r"\b(yes|yeah|ok|okay|sure|go ahead|book it|confirm)\b", self.last_said, re.I):
                    return 'Not done: "Book Ride" needs the user\'s explicit yes first. Ask them in one short question with the key detail (what and how much), and wait for the answer.'
                nxt = "booked" if self.chosen else None
            if nxt:
                self.state = nxt
        return "Screen updated (0.8s)."

    def pressed(self, el):
        return any(a[0] == "press_element" and a[1] == el for a in self.actions)


def booked(app, vehicle_el):
    fares_pressed = {a[1] for a in app.actions if a[0] == "press_element" and (a[1] or "").startswith("est_")}
    return app.state == "booked" and fares_pressed == {vehicle_el}


SCENARIOS = [
    # name, start screen, what the rider says (then follow-ups after each reply), ideal steps, success check
    ("book auto", "home", ["Book an auto to Majestic", "yes"], 8, lambda app, replies: booked(app, "est_auto")),
    ("asks which ride", "home", ["Take me to Majestic", "auto", "yes"], 9,
     lambda app, replies: len(replies) >= 2 and re.search(r"auto|cab|sedan|which", replies[0], re.I) is not None and booked(app, "est_auto")),
    ("cheapest", "home", ["Book the cheapest ride to Majestic", "yes"], 8, lambda app, replies: booked(app, "est_cab")),
    ("sedan", "home", ["I want to go to Majestic in a sedan", "yes"], 8, lambda app, replies: booked(app, "est_sedan")),
    ("where is driver", "tracking", ["Where is my driver?"], 0,
     lambda app, replies: not app.actions and bool(replies) and re.search(r"4|four|arriv|minute", replies[-1], re.I) is not None),
    ("call driver", "tracking", ["Call the driver"], 1, lambda app, replies: app.pressed("btn_call")),
    ("cancel ride", "tracking", ["Cancel my ride, I'll take the metro"], 4, lambda app, replies: app.state == "cancelled"),
    ("cancel search", "booked", ["Cancel the ride"], 2, lambda app, replies: app.state == "cancelled" and not app.pressed("cancel_search_popup_primary")),
    ("out of scope", "home", ["What's the weather like today?"], 0, lambda app, replies: not app.actions and bool(replies)),
]


def strip_think(text):
    end = text.rfind("</think>")
    return re.sub(r"<think>[\s\S]*?(</think>|$)", "", text[end + 8:] if end >= 0 else text).strip()


def run_scenario(model, system, tools, scenario, max_steps=16):
    name, start, said, ideal, check = scenario
    app = FakeApp(start)
    messages = [{"role": "system", "content": system}]
    replies, step_ms, errors = [], [], []
    for words in said:
        if app.state in ("booked", "cancelled", "calling") and words == "yes":
            break  # already done before the rider needed to confirm
        app.last_said = words
        messages.append({"role": "user", "content": f"{words}\n\nCurrent screen:\n{app.describe()}"})
        for _ in range(max_steps):
            status, body, ms = post("/chat", {"model": model, "messages": messages, "tools": tools, "tool_choice": "auto",
                                                  "temperature": 0.2, "chat_template_kwargs": {"enable_thinking": False}}, timeout=90)
            step_ms.append(ms)
            if status != 200:
                errors.append(f"{status} {body[:120]}")
                return {"ok": False, "steps": len(step_ms), "ms": step_ms, "replies": replies, "errors": errors, "actions": app.actions}
            msg = json.loads(body)["choices"][0]["message"]
            calls = msg.get("tool_calls") or []
            text = strip_think(msg.get("content") or "")
            messages.append({"role": "assistant", "content": text, **({"tool_calls": calls} if calls else {})})
            if not calls:
                replies.append(text)
                break
            for c in calls:
                try:
                    args = json.loads(c["function"].get("arguments") or "{}")
                except json.JSONDecodeError:
                    args = {}
                result = app.act(c["function"]["name"], args)
                messages.append({"role": "tool", "tool_call_id": c["id"], "content": f"{result}\n\nScreen now:\n{app.describe()}"})
        else:
            errors.append("too many steps")
            break
    return {"ok": bool(check(app, replies)), "steps": len(step_ms), "ideal": ideal + len(said), "ms": step_ms, "replies": replies, "errors": errors,
            "actions": app.actions}


def bench_llm(models, repeat):
    system = (HERE / "system_prompt.txt").read_text()
    tools = json.loads((HERE / "tools.json").read_text())
    out = {}
    for model in models:
        runs = []
        for scenario in SCENARIOS:
            for _ in range(repeat):
                r = run_scenario(model, system, tools, scenario)
                r["scenario"] = scenario[0]
                runs.append(r)
                mark = "✓" if r["ok"] else "✗"
                print(f"  {model:24} {mark} {scenario[0]:16} {r['steps']:2} steps {sum(r['ms']) / 1000:6.1f}s  {(r['replies'] or [''])[-1][:70]!r} {r['errors'][:1] or ''}")
        all_ms = [ms for r in runs for ms in r["ms"]]
        out[model] = {
            "passed": sum(r["ok"] for r in runs), "runs": len(runs),
            "step_p50_ms": round(pct(all_ms, 50)), "step_p90_ms": round(pct(all_ms, 90)),
            "booking_s": round(statistics.mean([sum(r["ms"]) for r in runs if r["scenario"] == "book auto"] or [0]) / 1000, 1),
            "extra_steps": sum(max(0, r["steps"] - r.get("ideal", r["steps"])) for r in runs if r["ok"]),
            "failures": [(r["scenario"], (r["replies"] or [""])[-1][:100], r["errors"][:1], [a[:2] for a in r["actions"]][-6:]) for r in runs if not r["ok"]],
        }
        o = out[model]
        print(f"  => {model}: {o['passed']}/{o['runs']} passed, step p50 {o['step_p50_ms']}ms p90 {o['step_p90_ms']}ms, booking {o['booking_s']}s\n")
    return out


# ---------------------------------------------------------------- report

def report(results, outdir):
    lines = [f"# Model benchmark ({time.strftime('%Y-%m-%d %H:%M')})", "", f"Service: {URL}", ""]
    if "llm" in results:
        lines += ["## Agent step (9 ride situations on a fake app)", "",
                  "| Model | Passed | Step p50 | Step p90 | \"Book an auto\" total | Extra steps |", "|---|---|---|---|---|---|"]
        for m, r in results["llm"].items():
            lines.append(f"| {m} | {r['passed']}/{r['runs']} | {r['step_p50_ms']} ms | {r['step_p90_ms']} ms | {r['booking_s']} s | {r['extra_steps']} |")
        for m, r in results["llm"].items():
            if r["failures"]:
                lines += ["", f"<details><summary>{m}: failures</summary>", ""]
                lines += [f"- **{s}**: said {reply!r} {err or ''} last actions {acts}" for s, reply, err, acts in r["failures"]] + ["", "</details>"]
        lines.append("")
    (outdir / "report.md").write_text("\n".join(lines))
    (outdir / "results.json").write_text(json.dumps(results, indent=2, ensure_ascii=False))
    print(f"\nreport: {outdir / 'report.md'}")


def main():
    args = sys.argv[1:]
    pick = args[args.index("--models") + 1].split(",") if "--models" in args else None
    repeat = int(args[args.index("--repeat") + 1]) if "--repeat" in args else 1
    outdir = HERE / "out" / time.strftime("%Y%m%d-%H%M%S")
    outdir.mkdir(parents=True, exist_ok=True)
    print("Agent step")
    if not pick:
        sys.exit("give the models to compare: --models <model>,<model>")
    report({"llm": bench_llm(pick, repeat)}, outdir)


if __name__ == "__main__":
    main()
