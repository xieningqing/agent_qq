"""将认证数据转换为 CPA (CLI-Proxy-API) 格式。

用法:
    python convert_to_cpa.py input.json [output_dir] [--type kiro|codex|openai]

    - input.json:  原始认证 JSON 文件（数组或单个对象）
    - output_dir:  输出目录（可选，默认按标签生成 cpa_kiro/cpa_codex）
    - --type:      CPA 标签；默认 kiro，openai 是 codex 的别名

如果输入是数组，会为每个账号生成一个单独的 JSON 文件。
"""

import argparse
import json
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


TYPE_ALIASES = {
    "kiro": "kiro",
    "codex": "codex",
    "openai": "codex",
}


def first(*values: Any) -> str:
    """返回第一个非空字符串。"""
    for value in values:
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def safe_name(value: str) -> str:
    """将字符串转为安全文件名。"""
    safe = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", value.strip())
    return safe.strip(" .") or "unknown"


def extract_region(profile_arn: str) -> str:
    """从 profileArn 中提取 region。"""
    match = re.search(r"arn:aws:codewhisperer:([^:]+):", profile_arn)
    if match:
        return match.group(1)
    return "us-east-1"


def convert_single(item: dict, account_type: str = "kiro") -> dict:
    """将单个认证对象转换为 CPA 格式。"""
    raw = item.get("kiro_auth_token_raw", {})

    access_token = first(item.get("access_token"), raw.get("accessToken"))
    refresh_token = first(item.get("refresh_token"), raw.get("refreshToken"))
    profile_arn = first(
        raw.get("profileArn"),
        item.get("kiro_profile_raw", {}).get("arn"),
    )

    email = first(
        item.get("email"),
        raw.get("email"),
        item.get("login_hint"),
        raw.get("loginHint"),
    )
    account_id = first(
        item.get("user_id"),
        raw.get("userId"),
        raw.get("user_id"),
    )

    expired = ""
    expires_at_iso = raw.get("expiresAt", "")
    expires_at_ts = item.get("expires_at")
    if expires_at_iso:
        try:
            dt = datetime.fromisoformat(expires_at_iso)
            expired = dt.strftime("%Y-%m-%dT%H:%M:%SZ")
        except (ValueError, TypeError):
            expired = expires_at_iso
    elif expires_at_ts:
        try:
            expired = datetime.fromtimestamp(
                int(expires_at_ts), timezone.utc
            ).strftime("%Y-%m-%dT%H:%M:%SZ")
        except (ValueError, TypeError, OSError):
            expired = ""

    cpa_item = {
        "access_token": access_token,
        "account_id": account_id,
        "disabled": False,
        "email": email,
        "expired": expired,
        "id_token": access_token,
        "last_refresh": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "refresh_token": refresh_token,
        "type": account_type,
        "websockets": False,
        "profile_arn": profile_arn,
        "region": extract_region(profile_arn) if profile_arn else "us-east-1",
    }
    return cpa_item


def convert(input_data: Any, account_type: str = "kiro") -> list[dict]:
    """转换输入数据（支持单个对象或数组）。"""
    if isinstance(input_data, list):
        return [convert_single(item, account_type) for item in input_data]
    return [convert_single(input_data, account_type)]


def write_cpa_file(account: dict[str, Any], output_root: str | Path) -> Path:
    """按日期/邮箱目录结构写入 CPA 文件。"""
    root = Path(output_root)
    email = safe_name(str(account.get("email") or account.get("account_id") or "unknown"))
    date_str = datetime.now().strftime("%Y-%m-%d")
    path = root / date_str / email / f"{email}-cpa.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(account, ensure_ascii=False, indent=2), encoding="utf-8")
    return path


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="将认证数据转换为 CPA (CLI-Proxy-API) 格式"
    )
    parser.add_argument("input", type=Path, help="原始认证 JSON 文件")
    parser.add_argument("output_dir", nargs="?", help="输出目录")
    parser.add_argument(
        "--type",
        dest="account_type",
        choices=TYPE_ALIASES,
        default="kiro",
        type=str.lower,
        help="CPA 标签：kiro、codex 或 openai（openai 会写为 codex）",
    )
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    account_type = TYPE_ALIASES[args.account_type]
    output_root = args.output_dir or f"cpa_{account_type}"

    if not args.input.exists():
        raise SystemExit(f"错误: 输入文件不存在: {args.input}")

    with args.input.open("r", encoding="utf-8") as file:
        input_data = json.load(file)

    accounts = convert(input_data, account_type)
    print(f"转换完成! 共 {len(accounts)} 个账号\n")

    for index, account in enumerate(accounts, 1):
        path = write_cpa_file(account, output_root)
        print(f"  [{index}] {account.get('email', 'unknown')}")
        print(f"      type: {account.get('type')}")
        print(f"      account_id: {account.get('account_id')}")
        print(f"      expired: {account.get('expired')}")
        print(f"      输出: {path.absolute()}\n")

    if accounts:
        print("--- 预览第一个账号 ---")
        preview = json.dumps(accounts[0], indent=2, ensure_ascii=False)
        print(preview[:800])
        if len(preview) > 800:
            print("...")


if __name__ == "__main__":
    main()
