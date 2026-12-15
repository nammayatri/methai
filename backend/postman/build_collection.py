"""Builds voice-assistant-service.postman_collection.json (run: python3 postman/build_collection.py).

One request per model the apps use, each with a description and a status test. Variables:
baseUrl and token (the rider's login token; anything when the service runs with AUTH_MODE=off).
"""
import json
from pathlib import Path

HERE = Path(__file__).parent

SCREEN = (
    "Screen: homeTab_homeScreen (Home stage)\nVisible text:\n- Good evening\n"
    "Interactive elements (refer to them by the id in brackets):\n"
    '- [btn_where] button "Where would you like to go?"\n- [tab_profile] button "Profile"'
)
CHOOSE = (
    "Screen: homeTab_homeScreen (ChooseRide stage)\nVisible text:\n- Choose a ride\n"
    "Interactive elements (refer to them by the id in brackets):\n"
    '- [est_auto] button "Auto ₹223 · 3 min"\n- [est_cab] button "Meter Cab ₹38 · 5 min"\n'
    '- [est_sedan] button "Sedan Premium ₹278 · 7 min"\n- [btn_book] button "Book Ride"'
)
SYSTEM = (
    "You are a voice assistant that operates a mobile app on the user's behalf by calling tools.\n\n"
    'Common flows:\n- Book a ride: Home → press "Where would you like to go?" → type the destination into '
    '"Where are you going?" → press the matching suggestion → "Confirm Location" → wait_for_screen → pick the '
    'vehicle the rider asked for (ask if they did not say) → "Book Ride".'
)
TOOLS = [
    {"type": "function", "function": {"name": "press_element", "description": "Press a button on the current screen.",
     "parameters": {"type": "object", "properties": {"element_id": {"type": "string"}}, "required": ["element_id"]}}},
    {"type": "function", "function": {"name": "type_text", "description": "Replace the text of a text input.",
     "parameters": {"type": "object", "properties": {"element_id": {"type": "string"}, "text": {"type": "string"}}, "required": ["element_id", "text"]}}},
    {"type": "function", "function": {"name": "wait_for_screen", "description": "Wait for the screen to finish loading.",
     "parameters": {"type": "object", "properties": {"seconds": {"type": "number"}}}}},
]


def test(*lines):
    return [{"listen": "test", "script": {"type": "text/javascript", "exec": list(lines)}}]


OK = test(
    "pm.test('200 OK', () => pm.response.to.have.status(200));",
    "console.log(pm.info.requestName, pm.response.responseTime + ' ms');",
)


def req(name, method, path, description, body=None, auth=True, tests=OK):
    headers = [{"key": "Content-Type", "value": "application/json"}] if body is not None else []
    if auth:
        headers.append({"key": "token", "value": "{{token}}", "description": "The rider's login token (same one the app sends to the rider backend)."})
    r = {
        "name": name,
        "request": {
            "method": method,
            "header": headers,
            "url": {"raw": "{{baseUrl}}" + path, "host": ["{{baseUrl}}"], "path": path.strip("/").split("/")},
            "description": description,
        },
        "event": tests,
    }
    if body is not None:
        r["request"]["body"] = {"mode": "raw", "raw": json.dumps(body, indent=2, ensure_ascii=False), "options": {"raw": {"language": "json"}}}
    return r


def chat(name, model, note, messages):
    return req(name, "POST", "/chat",
               f"One agent step with **{model}**. {note}\n\nBody: an OpenAI chat-completions request (`model`, `messages`, `tools`), exactly what the app sends. "
               "The messages carry the rider's words and the current screen as text. Answer: a chat completion whose message has either "
               "`tool_calls` (the app presses/types/waits and sends the next step) or `content` (spoken to the rider; the turn ends).",
               {"model": model, "messages": messages, "tools": TOOLS, "tool_choice": "auto"})


start = [{"role": "system", "content": SYSTEM}, {"role": "user", "content": f"Book an auto to Majestic\n\nCurrent screen:\n{SCREEN}"}]
choose = [{"role": "system", "content": SYSTEM}, {"role": "user", "content": f"Take me to Majestic\n\nCurrent screen:\n{CHOOSE}"}]

collection = {
    "info": {
        "name": "Voice assistant service",
        "schema": "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
        "description": (
            "Backend for the rider and driver apps' voice assistant (`methai/backend`).\n\n"
            "The phone listens and speaks; each step of a turn is one **/chat** call (the rider's words + the screen → a tool "
            "call or a reply), until the model answers with text. The service checks the login, rate-limits and relays to Grid "
            "with its key.\n\n"
            "Every route but /health needs the `token` header, checked with the rider backend (`/internal/auth`), or with the driver "
            "backend when `x-assistant-app: driver` is sent, unless the service runs with `AUTH_MODE=off`.\n\n"
            "Variables: `baseUrl` (default http://localhost:8790), `token`. Grid models need the Juspay network."
        ),
    },
    "variable": [
        {"key": "baseUrl", "value": "http://localhost:8790"},
        {"key": "token", "value": "dev", "description": "Rider login token. Any value works with AUTH_MODE=off."},
    ],
    "item": [
        {"name": "Service", "description": "Health and the list of models.", "item": [
            req("Health", "GET", "/health", "Is the service up? No login needed. Answers `ok`.", auth=False),
            req("Models", "GET", "/models", "The models the apps use, with a note on each, and whether the Grid key is set."),
        ]},
        {"name": "Agent step (/chat)", "description": "One step of the assistant: rider's words + screen → a tool call or a reply. Pick the model with `model`.", "item": [
            chat("ming-3: first step of a booking", "ming-3", "Grid's Ming 3. Expect `press_element(btn_where)`.", start),
            chat("ming-3: rider didn't name a vehicle", "ming-3", "On the ride list without a vehicle named, expect a reply asking which ride, with fares.", choose),
            chat("open-large", "open-large", "Grid LLM (GLM 5.3 / MiMo v2.6 Pro); the apps' first fallback.", start),
            chat("glm-latest", "glm-latest", "Grid LLM (GLM 5.3).", start),
            chat("open-fast", "open-fast", "Grid LLM (DeepSeek V4.1 Flash).", start),
        ]},
    ],
}

out = HERE / "voice-assistant-service.postman_collection.json"
out.write_text(json.dumps(collection, indent=2, ensure_ascii=False))
print(f"wrote {out} ({sum(len(f['item']) for f in collection['item'])} requests)")
