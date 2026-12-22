"""Portable, user-owned Agent preferences and an instance-bound setup receipt."""
import hashlib
import hmac
import json
import os
from pathlib import Path
import secrets
import sys
import tempfile
import threading
import time

from pdf_backend import ApiError


def installation_root():
    default = Path(sys.executable if getattr(sys, "frozen", False) else __file__).resolve().parent
    return Path(os.environ.get("PDF_NOTER_INSTALL_ROOT") or default).resolve()


def write_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=str(path.parent), delete=False) as stream:
        temp = Path(stream.name)
        try:
            json.dump(data, stream, ensure_ascii=False, separators=(",", ":"))
            stream.flush()
            os.fsync(stream.fileno())
        except Exception:
            stream.close()
            temp.unlink(missing_ok=True)
            raise
    try:
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)


class AgentSetup:
    def __init__(self, data, web_root, root=None):
        self.file = Path(data) / "agent-setup.json"
        self.root = root or installation_root()
        self.skill = Path(web_root) / "agent-skill"
        self.lock = threading.RLock()
        self.challenge = None
        self.issued = 0
        try:
            self.config = json.loads(self.file.read_text(encoding="utf-8"))
        except FileNotFoundError:
            self.config = {}

    def save(self, **changes):
        with self.lock:
            config = dict(self.config, **changes)
            write_json(self.file, config)
            self.config = config

    def state(self):
        with self.lock:
            return {"state": self.config.get("state", "new"), "client": self.config.get("client", ""),
                    "style": self.config.get("style", ""), "reference": self.config.get("reference"),
                    "waiting": bool(self.challenge)}

    def skip(self):
        with self.lock:
            if self.config.get("state") != "complete":
                self.save(state="skipped")
            self.challenge = None
            return self.state()

    def prompt(self):
        with self.lock:
            if not self.challenge or time.time() - self.issued > 1800:
                self.challenge = secrets.token_urlsafe(24)
                self.issued = time.time()
            exe = self.root / ("PDFNoterMCP" if sys.platform.startswith("linux") else "PDFNoterMCP.exe")
            # The detailed Skill is retrieved over MCP, so it survives slot changes.
            command = ("/usr/bin/flatpak，参数为 run --command=PDFNoterMCP io.github.Sayuqwq.PDFNoter"
                       if sys.platform.startswith("linux") and Path("/.flatpak-info").is_file()
                       else json.dumps(str(exe), ensure_ascii=False) + "，无参数")
            prompt = (f"请为当前用户的这个 Agent 配置页笺 PDF。注册名 pdf_noter，stdio 命令用绝对路径 "
                      f"{command}。合并设置并保留其他 MCP、Skill 和规则。"
                      "使用当前客户端支持的用户级 MCP 配置，重新加载连接。从刚注册的 pdf_noter 调用 "
                      "get_setup_guide，按返回的安装说明把 Skill 安装到本客户端。全局规则只添加返回的一行，重复执行只更新同一入口。"
                      "批注风格由我指定。完成配置后通过该客户端的新连接调用 "
                      f'complete_setup，参数 {{"challenge":"{self.challenge}"}}。请以工具回执确认完成。')
            return dict(self.state(), prompt=prompt)

    def guide(self):
        return {"name": "pdf-noter", "globalRule": "操作页笺 PDF 时使用 pdf-noter Skill 和 pdf_noter MCP。",
                "installation": "把 files 中的相对路径按原结构写入当前 Agent 的用户技能目录 pdf-noter/。"
                                "Codex 使用其用户 skills 目录，Claude Code 使用用户 .claude/skills。"
                                "其他 Agent 使用其原生技能目录，若无技能机制，保存到用户规则文件旁并在全局入口加上 SKILL.md 路径。"
                                "仅合并页笺条目并保留该用户其他配置。取得工具回执后向用户报告。",
                "files": {p.relative_to(self.skill).as_posix(): p.read_text(encoding="utf-8")
                          for p in sorted(self.skill.rglob("*.md"))}}

    def complete(self, code, connection):
        with self.lock:
            receipt = hashlib.sha256(code.encode()).hexdigest()
            if not isinstance(connection, dict) or not isinstance(connection.get("installRoot"), str):
                raise ApiError("请重新连接当前安装的页笺 MCP。", 409)
            if Path(connection["installRoot"]).resolve() != self.root:
                raise ApiError("MCP 路径属于另一份页笺，请使用向导给出的路径。", 409)
            if self.config.get("receipt") == receipt and not self.challenge:
                return self.state()
            started = connection.get("started")
            if (not self.challenge or not hmac.compare_digest(code, self.challenge) or
                    time.time() - self.issued > 1800):
                raise ApiError("校验码已失效，请从当前向导重新复制。", 409)
            if type(started) not in (float, int) or started < self.issued or not connection.get("client"):
                raise ApiError("请重新加载 Agent 的 MCP 连接，再完成初始化。", 409)
            self.save(state="complete", receipt=receipt, client=str(connection["client"])[:100])
            self.challenge = None
            return self.state()
