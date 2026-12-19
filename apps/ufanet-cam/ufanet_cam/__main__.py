import argparse
import getpass
import os

from .client import TokenStore, UfanetClient


def _default_state() -> str:
    return os.environ.get("UFANET_CAM_STATE", "/var/lib/ufanet-cam/tokens.json")


def _client(state: str) -> UfanetClient:
    return UfanetClient(TokenStore(state))


def cmd_login(args: argparse.Namespace) -> None:
    contract = input("Договор: ").strip()
    password = getpass.getpass("Пароль: ")
    client = _client(args.state)
    client.login(contract, password)
    cams = client.cameras()
    print(f"OK, найдено камер: {len(cams)}")


def cmd_cameras(args: argparse.Namespace) -> None:
    client = _client(args.state)
    for cam in client.cameras():
        print(f"{cam['id']}\t{cam['title']}")


def cmd_run(args: argparse.Namespace) -> None:
    from .server import make_server

    client = _client(args.state)
    server = make_server(client, args.host, args.port)
    print(f"Слушаю http://{args.host}:{args.port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


def main() -> None:
    parser = argparse.ArgumentParser(prog="ufanet_cam")
    sub = parser.add_subparsers(dest="command", required=True)

    p_login = sub.add_parser("login", help="Войти и сохранить токены")
    p_login.add_argument("--state", default=_default_state())
    p_login.set_defaults(func=cmd_login)

    p_cameras = sub.add_parser("cameras", help="Показать камеры")
    p_cameras.add_argument("--state", default=_default_state())
    p_cameras.set_defaults(func=cmd_cameras)

    p_run = sub.add_parser("run", help="Запустить HTTP API")
    p_run.add_argument("--state", default=_default_state())
    p_run.add_argument("--host", default="127.0.0.1")
    p_run.add_argument("--port", type=int, default=8790)
    p_run.set_defaults(func=cmd_run)

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
