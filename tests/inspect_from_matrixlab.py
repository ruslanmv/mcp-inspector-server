"""External observer for the two disposable loopback ports supplied by Vitest."""

import asyncio
import json
import re
import sys

import httpx
from app.hello_oracle import REVISION, SCHEMA, TEXT
from mcp import ClientSession
from mcp.client.streamable_http import streamablehttp_client


async def observe(inspector, target):
    def permitted():
        return all(
            re.fullmatch(r"http://127\.0\.0\.1:[1-9][0-9]{0,4}/mcp", address)
            for address in (inspector, target)
        ) and inspector != target

    if not permitted():
        raise ValueError("Expected disposable loopback fixtures")
    headers = {"Authorization": "Bearer fixture-only"}

    def local_client(**options):
        return httpx.AsyncClient(trust_env=False, follow_redirects=False, **options)

    async with streamablehttp_client(
        inspector, headers=headers, httpx_client_factory=local_client
    ) as (read, write, _):
        async with ClientSession(read, write) as session:
            await session.initialize()

            async def check(name, **args):
                result = await session.call_tool(
                    "inspector." + name, arguments={"targetUrl": target, **args}
                )
                if result.isError or len(result.content) != 1:
                    raise ValueError("Unexpected inspector response")
                return json.loads(result.content[0].text)

            ping = await check("ping_server")
            tools = (await check("list_capabilities"))["tools"]
            if (
                ping["ok"] is not True
                or ping["serverVersion"] != {"name": "controlled-http-hello", "version": "1.0.0"}
                or tools != [{"name": "hello", "inputSchema": SCHEMA}]
                or not permitted()
            ):
                raise ValueError("Unexpected target")
            result = await check("invoke_tool_test", toolName="hello", arguments={})
            return {
                "revision": REVISION,
                "match": result.get("isError", False) is False
                and result["content"] == [{"type": "text", "text": TEXT}],
            }


if __name__ == "__main__":
    print(json.dumps(asyncio.run(asyncio.wait_for(observe(*sys.argv[1:]), timeout=7))))
