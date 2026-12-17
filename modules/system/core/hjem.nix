{
  inputs,
  ...
}:
{
  flake.modules.nixos.base = {
    imports = [ inputs.hjem.nixosModules.default ];

    hjem = {
      clobberByDefault = true;
      users.well = { };
    };
  };
}
