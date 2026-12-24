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
        in
        {
          default = pkgs.mkShell {
            packages =
              with pkgs;
              [
                rust
                # package.json pins bun@1.4.0; this is the 1.4.x that flake.lock carries.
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
