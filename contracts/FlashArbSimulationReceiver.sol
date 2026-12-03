// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC20Minimal {
    function balanceOf(address account) external view returns (uint256);
    function approve(address spender, uint256 value) external returns (bool);
}

interface IAaveV3PoolMinimal {
    function flashLoanSimple(
        address receiverAddress,
        address asset,
        uint256 amount,
        bytes calldata params,
        uint16 referralCode
    ) external;
}

interface IV3SwapRouter02Minimal {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

interface IUniswapV2Router02Minimal {
    function swapExactTokensForTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external returns (uint256[] memory amounts);
}

/**
 * @title FlashArbSimulationReceiver
 * @notice Simulation-only Aave V3 flash-loan receiver restricted to local Anvil test chain (31337).
 *         Cannot be deployed or executed on Ethereum Mainnet (chainId 1).
 *         Never executes arbitrary calldata; supports only typed Uniswap V3 and V2 swap steps.
 */
contract FlashArbSimulationReceiver {
    uint256 public constant SIMULATION_CHAIN_ID = 31337;

    enum DexKind {
        UniswapV3,
        UniswapV2
    }

    struct SwapStep {
        DexKind dexKind;
        address router;
        address tokenIn;
        address tokenOut;
        uint24 fee;
        uint256 minAmountOut;
    }

    error MainnetExecutionForbidden(uint256 chainId);
    error SimulationChainOnly(uint256 chainId, uint256 expectedChainId);
    error NotOwner();
    error CallerNotAavePool(address caller);
    error InvalidInitiator(address initiator);
    error ReentrancyBlocked();
    error InvalidStepCount();
    error InvalidRouteContinuity(uint256 stepIndex);
    error RouterNotAllowlisted(address router);
    error TokenNotAllowlisted(address token);
    error InsufficientStepOutput(uint256 stepIndex, uint256 actualOutput, uint256 minOutput);
    error InsufficientRepayment(uint256 balance, uint256 requiredRepayment);
    error InsufficientProfit(uint256 actualProfit, uint256 requiredMinProfit);
    error ApprovalFailed(address token, address spender);

    address public immutable AAVE_POOL;
    address public immutable OWNER;

    mapping(address => bool) public allowedRouters;
    mapping(address => bool) public allowedTokens;

    uint256 private locked = 1;

    modifier nonReentrant() {
        if (locked != 1) revert ReentrancyBlocked();
        locked = 2;
        _;
        locked = 1;
    }

    function _requireSimulationChain() private view {
        if (block.chainid == 1) revert MainnetExecutionForbidden(block.chainid);
        if (block.chainid != SIMULATION_CHAIN_ID) {
            revert SimulationChainOnly(block.chainid, SIMULATION_CHAIN_ID);
        }
    }

    constructor(
        address aavePool,
        address owner,
        address[] memory initialRouters,
        address[] memory initialTokens
    ) {
        _requireSimulationChain();
        require(aavePool != address(0), "ZERO_POOL");
        require(owner != address(0), "ZERO_OWNER");
        AAVE_POOL = aavePool;
        OWNER = owner;

        for (uint256 i = 0; i < initialRouters.length; i++) {
            require(initialRouters[i] != address(0), "ZERO_ROUTER");
            allowedRouters[initialRouters[i]] = true;
        }
        for (uint256 i = 0; i < initialTokens.length; i++) {
            require(initialTokens[i] != address(0), "ZERO_TOKEN");
            allowedTokens[initialTokens[i]] = true;
        }
    }

    function simulateFlashLoanArbitrage(
        address asset,
        uint256 amount,
        SwapStep[] calldata steps,
        uint256 minProfit
    ) external {
        _requireSimulationChain();
        if (msg.sender != OWNER) revert NotOwner();
        if (!allowedTokens[asset]) revert TokenNotAllowlisted(asset);
        if (steps.length < 2) revert InvalidStepCount();

        bytes memory params = abi.encode(steps, minProfit);
        IAaveV3PoolMinimal(AAVE_POOL).flashLoanSimple(address(this), asset, amount, params, 0);
    }

    function executeOperation(
        address asset,
        uint256 amount,
        uint256 premium,
        address initiator,
        bytes calldata params
    ) external nonReentrant returns (bool) {
        _requireSimulationChain();
        if (msg.sender != AAVE_POOL) revert CallerNotAavePool(msg.sender);
        if (initiator != address(this)) revert InvalidInitiator(initiator);
        if (!allowedTokens[asset]) revert TokenNotAllowlisted(asset);

        // Exclude any pre-existing receiver balance so subsidies can never count toward repayment or profit.
        uint256 balanceBeforeLoan = IERC20Minimal(asset).balanceOf(address(this)) - amount;

        (SwapStep[] memory steps, uint256 minProfit) = abi.decode(params, (SwapStep[], uint256));
        if (steps.length < 2) revert InvalidStepCount();
        if (steps[0].tokenIn != asset) revert InvalidRouteContinuity(0);
        if (steps[steps.length - 1].tokenOut != asset) revert InvalidRouteContinuity(steps.length - 1);

        uint256 currentAmount = amount;

        for (uint256 i = 0; i < steps.length; i++) {
            SwapStep memory step = steps[i];
            if (!allowedRouters[step.router]) revert RouterNotAllowlisted(step.router);
            if (!allowedTokens[step.tokenIn]) revert TokenNotAllowlisted(step.tokenIn);
            if (!allowedTokens[step.tokenOut]) revert TokenNotAllowlisted(step.tokenOut);
            if (i + 1 < steps.length && step.tokenOut != steps[i + 1].tokenIn) {
                revert InvalidRouteContinuity(i);
            }

            uint256 outBalanceBefore = IERC20Minimal(step.tokenOut).balanceOf(address(this));
            _safeApprove(step.tokenIn, step.router, 0);
            _safeApprove(step.tokenIn, step.router, currentAmount);

            if (step.dexKind == DexKind.UniswapV3) {
                IV3SwapRouter02Minimal(step.router).exactInputSingle(
                    IV3SwapRouter02Minimal.ExactInputSingleParams({
                        tokenIn: step.tokenIn,
                        tokenOut: step.tokenOut,
                        fee: step.fee,
                        recipient: address(this),
                        amountIn: currentAmount,
                        amountOutMinimum: step.minAmountOut,
                        sqrtPriceLimitX96: 0
                    })
                );
            } else {
                address[] memory path = new address[](2);
                path[0] = step.tokenIn;
                path[1] = step.tokenOut;
                IUniswapV2Router02Minimal(step.router).swapExactTokensForTokens(
                    currentAmount,
                    step.minAmountOut,
                    path,
                    address(this),
                    block.timestamp
                );
            }

            _safeApprove(step.tokenIn, step.router, 0);

            uint256 outBalanceAfter = IERC20Minimal(step.tokenOut).balanceOf(address(this));
            uint256 actualOutput = outBalanceAfter - outBalanceBefore;
            if (actualOutput < step.minAmountOut) {
                revert InsufficientStepOutput(i, actualOutput, step.minAmountOut);
            }
            currentAmount = actualOutput;
        }

        uint256 repayment = amount + premium;
        uint256 finalBalance = IERC20Minimal(asset).balanceOf(address(this));
        uint256 requiredBalance = balanceBeforeLoan + repayment;
        if (finalBalance < requiredBalance) {
            uint256 tradeProceeds = finalBalance > balanceBeforeLoan ? finalBalance - balanceBeforeLoan : 0;
            revert InsufficientRepayment(tradeProceeds, repayment);
        }

        uint256 netProfit = finalBalance - requiredBalance;
        if (netProfit < minProfit) {
            revert InsufficientProfit(netProfit, minProfit);
        }

        _safeApprove(asset, AAVE_POOL, 0);
        _safeApprove(asset, AAVE_POOL, repayment);
        return true;
    }

    function _safeApprove(address token, address spender, uint256 value) private {
        (bool success, bytes memory data) = token.call(
            abi.encodeWithSelector(IERC20Minimal.approve.selector, spender, value)
        );
        if (!success || (data.length != 0 && !abi.decode(data, (bool)))) {
            revert ApprovalFailed(token, spender);
        }
    }
}
