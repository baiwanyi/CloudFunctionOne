/** device-flow.mjs 公开契约的 TypeScript 声明，供测试与调用方静态校验。 */

export interface DeviceFlowStep {
    readonly name: string
    readonly isOk: boolean
    readonly detail: string
}

export interface DeviceFlowResult {
    readonly steps: readonly DeviceFlowStep[]
    readonly isAllPassed: boolean
}

export interface DeviceFlowOptions {
    readonly base: string
    readonly apiKey: string
    readonly group: string
    readonly deviceName?: string
}

export function runDeviceFlow(options: DeviceFlowOptions): Promise<DeviceFlowResult>
