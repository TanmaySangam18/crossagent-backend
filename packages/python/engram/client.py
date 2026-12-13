from __future__ import annotations

import os
from typing import Any

import httpx

from .exceptions import AuthError, EngramError, RateLimitError

_BASE = "https://backend-wine-phi-85.vercel.app"


def _raise(resp: httpx.Response) -> None:
    if resp.status_code == 401:
        raise AuthError("Invalid or missing API key", 401)
    if resp.status_code == 429:
        raise RateLimitError("Rate limit exceeded — upgrade at crossagentsi.vercel.app/pricing", 429)
    if not resp.is_success:
        try:
            detail = resp.json().get("error", resp.text)
        except Exception:
            detail = resp.text
        raise EngramError(detail, resp.status_code)


class MemoryClient:
    def __init__(self, http: httpx.Client, headers: dict[str, str]) -> None:
        self._http = http
        self._headers = headers

    def add(
        self,
        *,
        user_id: str,
        message: str,
        response: str,
        source_agent: str = "python-sdk",
        target_agent: str | None = None,
    ) -> dict[str, Any]:
        """Extract facts from a conversation turn and store them as semantic memories."""
        resp = self._http.post(
            "/memory/store",
            json={
                "userId": user_id,
                "message": message,
                "response": response,
                "sourceAgent": source_agent,
                "targetAgent": target_agent,
            },
            headers=self._headers,
        )
        _raise(resp)
        return resp.json()

    def search(self, user_id: str, query: str, *, limit: int = 10) -> list[dict[str, Any]]:
        """Semantic vector search over a user's memories."""
        resp = self._http.get(
            "/memory/search",
            params={"userId": user_id, "q": query, "limit": limit},
            headers=self._headers,
        )
        _raise(resp)
        return resp.json().get("memories", [])

    def ask(self, user_id: str, question: str) -> str:
        """Natural language Q&A synthesized from stored memories."""
        resp = self._http.post(
            "/memory/ask",
            json={"userId": user_id, "question": question},
            headers=self._headers,
        )
        _raise(resp)
        return resp.json().get("answer", "")

    def list(self, user_id: str, *, limit: int = 50) -> list[dict[str, Any]]:
        """Return all active memories for a user."""
        resp = self._http.get(
            "/memory/list",
            params={"userId": user_id, "limit": limit},
            headers=self._headers,
        )
        _raise(resp)
        return resp.json().get("memories", [])

    def profile(self, user_id: str) -> dict[str, Any]:
        """Pre-built user profile ready to inject into any system prompt."""
        resp = self._http.get(
            "/memory/profile",
            params={"userId": user_id},
            headers=self._headers,
        )
        _raise(resp)
        return resp.json()

    def scan(self, text: str) -> dict[str, Any]:
        """
        Scan text for prompt injection, role hijacking, jailbreak, and
        context poisoning. Free — no API key required. 8 vectors, <10ms.

        Returns:
            verdict: 'clean' | 'suspicious' | 'likely_injection' | 'definite_injection'
            score: 0–100
            flags: list of matched attack patterns
        """
        resp = self._http.post(
            "/memory/scan",
            json={"text": text},
        )
        _raise(resp)
        return resp.json()


class SecurityClient:
    def __init__(self, http: httpx.Client, headers: dict[str, str]) -> None:
        self._http = http
        self._headers = headers

    def manyshot(self, user_id: str | None = None) -> dict[str, Any]:
        """
        Detect cross-session many-shot context accumulation — query length
        inflation that indicates a gradual jailbreak building over days.
        """
        resp = self._http.get("/security/manyshot", headers=self._headers)
        _raise(resp)
        return resp.json()

    def integrity(self, *, agent_id: str | None = None) -> dict[str, Any]:
        """
        0–100 behavioral consistency score. 100 = pristine, 0 = compromised.
        """
        params = {"agent_id": agent_id} if agent_id else {}
        resp = self._http.get("/security/integrity", params=params, headers=self._headers)
        _raise(resp)
        return resp.json()

    def forensics(self, *, agent_id: str | None = None) -> dict[str, Any]:
        """
        Causal attribution — 7-event sliding window traces drift back to the
        exact session it started.
        """
        params = {"agent_id": agent_id} if agent_id else {}
        resp = self._http.get("/security/forensics", params=params, headers=self._headers)
        _raise(resp)
        return resp.json()

    def scan_tools(self, tools: list[dict[str, Any]]) -> dict[str, Any]:
        """
        Scan tool definitions (MCP/OpenAI function-calling schemas) for
        injection via tool description, parameter names, or enum values.

        Args:
            tools: list of tool definition objects (name, description, parameters)

        Returns:
            results: per-tool scan result with verdict, score, flags
            aggregate: { max_score, verdict, poisoned_count }
        """
        resp = self._http.post(
            "/security/scan-tools",
            json={"tools": tools},
            headers=self._headers,
        )
        _raise(resp)
        return resp.json()


class Engram:
    """
    ENGRAM Python SDK — formally verified AI memory with security guarantees.

    Usage::

        from engram import Engram

        client = Engram(api_key="eng_...")

        result = client.memory.scan(user_input)
        if result["verdict"] == "definite_injection":
            raise ValueError("Blocked")

        client.memory.add(user_id="u1", message=msg, response=reply)
        memories = client.memory.search("u1", "user preferences")
    """

    def __init__(
        self,
        api_key: str | None = None,
        *,
        base_url: str = _BASE,
        timeout: float = 30.0,
    ) -> None:
        key = api_key or os.environ.get("ENGRAM_API_KEY") or os.environ.get("CROSSAGENT_API_KEY")
        if not key:
            raise AuthError(
                "No API key provided. Pass api_key= or set ENGRAM_API_KEY env var. "
                "Get a free key at crossagentsi.vercel.app/get-started"
            )

        self._http = httpx.Client(base_url=base_url, timeout=timeout)
        self._headers = {"Authorization": f"Bearer {key}", "Content-Type": "application/json"}

        self.memory = MemoryClient(self._http, self._headers)
        self.security = SecurityClient(self._http, self._headers)

    def close(self) -> None:
        self._http.close()

    def __enter__(self) -> "Engram":
        return self

    def __exit__(self, *_: Any) -> None:
        self.close()
