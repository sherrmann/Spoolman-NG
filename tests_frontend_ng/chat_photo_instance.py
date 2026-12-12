"""Isolated browser fixture for the label-to-chat flow, including the model's HTTP boundary."""

# ruff: noqa: INP001 -- standalone Playwright fixture process.

import json
import os
import socket
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import uvicorn

LABEL = {"vendor": "Cedar Mill", "name": "Quarry Blue", "material": "PETG", "weight_g": 750}
CATALOG = {
    "id": "cedar_quarry_blue",
    "manufacturer": LABEL["vendor"],
    "name": LABEL["name"],
    "material": LABEL["material"],
    "density": 1.279,
    "diameter": 2.85,
    "weight": 750,
}


class Provider(BaseHTTPRequestHandler):
    """Return a proposal only after receiving the real catalog tool result."""

    def do_POST(self) -> None:
        """Read the synthetic label or use the catalog measurements for a pending proposal."""
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path != "/v1/chat/completions":
            self.send_error(404)
            return
        messages = payload["messages"]
        if payload["model"] == "fixture-vision":
            parts = messages[0]["content"]
            if not parts[1]["image_url"]["url"].startswith("data:image/"):
                self.send_error(400, "Missing image")
                return
            message = {"content": json.dumps(LABEL)}
        elif messages[-1]["role"] == "tool" and messages[-2]["tool_calls"][0]["function"]["name"] == "catalog_lookup":
            row = json.loads(messages[-1]["content"])["matches"][0]
            if row["external_id"] != CATALOG["id"] or LABEL["name"] not in messages[-3]["content"]:
                self.send_error(400, "Missing label or catalog match")
                return
            args = {
                "name": row["name"],
                "vendor_name": row["vendor"],
                "material": row["material"],
                "density": row["density"],
                "diameter": row["diameter_mm"],
                "weight_g": row["weight_g"],
            }
            message = {
                "content": None,
                "tool_calls": [
                    {
                        "id": "add_quarry_blue",
                        "type": "function",
                        "function": {"name": "create_filament", "arguments": json.dumps(args)},
                    }
                ],
            }
        else:
            message = {"content": "Finished reviewing the label."}
        data = json.dumps({"choices": [{"message": {"role": "assistant", **message}}]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def main() -> None:
    root = Path(__file__).resolve().parents[1]
    os.chdir(root)
    sys.path.insert(0, str(root))
    data = Path(sys.argv[1]).resolve()
    cache = data / "cache"
    cache.mkdir(parents=True)
    (cache / "filaments.json").write_text(json.dumps([CATALOG]), encoding="utf-8")
    provider = ThreadingHTTPServer(("127.0.0.1", 0), Provider)
    threading.Thread(target=provider.serve_forever, daemon=True).start()
    os.environ.update(
        PATH=str(Path(sys.executable).parent) + os.pathsep + os.environ["PATH"],
        SPOOLMAN_DIR_DATA=str(data),
        SPOOLMAN_API_TOKEN="",
        SPOOLMAN_DIR_LOGS=str(data / "logs"),
        SPOOLMAN_DB_TYPE="sqlite",
        SPOOLMAN_LEGACY_CLIENT="TRUE" if sys.argv[2] == "classic" else "FALSE",
        EXTERNAL_DB_URL="",
        SPOOLMAN_UPDATE_CHECK="false",
        NO_PROXY="127.0.0.1,localhost",
        SPOOLMAN_AI_BASE_URL=f"http://127.0.0.1:{provider.server_port}/v1",
        SPOOLMAN_AI_MODEL="fixture-chat",
        SPOOLMAN_AI_VISION_MODEL="fixture-vision",
        SPOOLMAN_AI_API_KEY="",
    )
    # CI prepares its databases the same way: finish migrations before the app opens
    # its own connections. The executable and the app share the fixture environment.
    subprocess.run([sys.executable, "-m", "alembic", "upgrade", "head"], cwd=root, check=True)
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()

        class ReadyServer(uvicorn.Server):
            async def startup(self, sockets: list[socket.socket] | None = None) -> None:
                await super().startup(sockets=sockets)
                if self.started:
                    # On Windows, the migration subprocess inherits stdin during
                    # startup. Wait until it finishes before reading the parent pipe.
                    threading.Thread(target=stop_when_parent_exits, daemon=True).start()
                    sys.stdout.write(f"CHAT_PHOTO_URL=http://127.0.0.1:{listener.getsockname()[1]}\n")
                    sys.stdout.flush()

        server = ReadyServer(uvicorn.Config("spoolman.main:app", log_level="warning"))

        def stop_when_parent_exits() -> None:
            sys.stdin.buffer.read()
            server.should_exit = True

        try:
            server.run(sockets=[listener])
        finally:
            provider.shutdown()
            provider.server_close()


if __name__ == "__main__":
    main()
