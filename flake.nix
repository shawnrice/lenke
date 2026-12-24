{
  description = "lenke: Rust (native and wasm32), mold, Bun and Node";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    rust-overlay = {
      url = "github:oxalica/rust-overlay";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs =
    { nixpkgs, rust-overlay, ... }:
    let
      each =
        f:
        nixpkgs.lib.genAttrs [ "aarch64-darwin" "x86_64-linux" ] (
          system:
          f (
            import nixpkgs {
              inherit system;
              overlays = [ rust-overlay.overlays.default ];
            }
          )
        );
    in
    {
      devShells = each (
        pkgs:
        let
          inherit (pkgs) lib;
          isLinux = pkgs.stdenv.hostPlatform.isLinux;
          # Keep in step with dtolnay/rust-toolchain@1.96.0 in .github/workflows/ci.yml.
          # wasm32 is for the build-wasm targets.
          rust = pkgs.rust-bin.stable."1.96.0".default.override {
            targets = [ "wasm32-unknown-unknown" ];
            extensions = [
              "rust-src"
              "rust-analyzer"
            ];
          };
          # Keep in step with "packageManager" in package.json and bun-version in ci.yml.
          # nixpkgs lags Bun releases, so the version is pinned here; the hashes are the ones
          # in the release's SHASUMS256.txt.
          bun = pkgs.bun.overrideAttrs (
            final: prev: {
              version = "1.5.0";
              passthru = prev.passthru // {
                sources = {
                  aarch64-darwin = pkgs.fetchurl {
                    url = "https://github.com/oven-sh/bun/releases/download/bun-v${final.version}/bun-darwin-aarch64.zip";
                    hash = "sha256-8ZTCyXwYzzseVbW+hrzG8x2PthThltomaYbfRAJ+bmc=";
                  };
                  x86_64-linux = pkgs.fetchurl {
                    url = "https://github.com/oven-sh/bun/releases/download/bun-v${final.version}/bun-linux-x64-baseline.zip";
                    hash = "sha256-leV+7L4V1FcLA1O60Onu4zZWyKTlM67oZ3ga2+LacB0=";
                  };
                };
              };
            }
          );
        in
        {
          default = pkgs.mkShell {
            packages =
              with pkgs;
              [
                rust
                bun
                # @lenke/node is tested with `node --test`.
                nodejs
              ]
              # .cargo/config.toml passes -fuse-ld=mold on x86_64 Linux. nixpkgs' mold
              # is wrapped, so it adds the nix library paths the way the default
              # linker does.
              ++ lib.optionals isLinux [ mold ];
          };
        }
      );
    };
}
