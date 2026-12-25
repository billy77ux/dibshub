// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {GpuOptions} from "../src/GpuOptions.sol";
import {MockUSDC} from "../src/MockUSDC.sol";

/// @notice Deploys GpuOptions, plus MockUSDC when USDC_ADDRESS is unset or empty.
///
/// Signing: uses DEPLOYER_PRIVATE_KEY if it is set, otherwise the wallet passed to forge (--account or
/// --private-key).
///
/// Optional: OWNER_ADDRESS and REPORTER_ADDRESS. Both default to the deployer.
contract DeployDibsHub is Script {
    uint256 internal constant BASE_SEPOLIA = 84532;
    uint256 internal constant ROBINHOOD_TESTNET = 46630;
    uint256 internal constant ANVIL = 31337;

    error UnsupportedChain(uint256 chainId);
    error TokenHasNoCode(address token);

    function run() external returns (GpuOptions hub, address token) {
        if (block.chainid != BASE_SEPOLIA && block.chainid != ROBINHOOD_TESTNET && block.chainid != ANVIL) {
            revert UnsupportedChain(block.chainid);
        }

        address deployer;
        if (_isSet("DEPLOYER_PRIVATE_KEY")) {
            uint256 key = vm.envUint("DEPLOYER_PRIVATE_KEY");
            deployer = vm.addr(key);
            vm.startBroadcast(key);
        } else {
            vm.startBroadcast();
            (, deployer,) = vm.readCallers();
        }

        address owner = _isSet("OWNER_ADDRESS") ? vm.envAddress("OWNER_ADDRESS") : deployer;
        address reporter = _isSet("REPORTER_ADDRESS") ? vm.envAddress("REPORTER_ADDRESS") : deployer;

        if (_isSet("USDC_ADDRESS")) {
            token = vm.envAddress("USDC_ADDRESS");
            if (token.code.length == 0) revert TokenHasNoCode(token);
        } else {
            token = address(new MockUSDC());
        }
        hub = new GpuOptions(IERC20(token), owner, reporter);
        vm.stopBroadcast();

        console2.log("Chain id:  ", block.chainid);
        console2.log("USDC:      ", token);
        console2.log("GpuOptions:", address(hub));
        console2.log("Owner:     ", owner);
        console2.log("Reporter:  ", reporter);
    }

    /// @dev Treats a variable left empty in .env the same as one that is not set.
    function _isSet(string memory name) private view returns (bool) {
        return bytes(vm.envOr(name, string(""))).length != 0;
    }
}
