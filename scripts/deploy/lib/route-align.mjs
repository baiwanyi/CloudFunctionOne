/**
 * 网关路由目标对齐判定：用于部署前跳过无需改动的 routes edit。
 * 复用约定：与 deploy-functions.mjs 使用同一套路由快照字段，纯函数无副作用便于单测。
 * 关键约束：仅当上游类型、版本、路径透传与函数名全部符合目标时才判定已对齐，避免误跳过校正。
 */

/**
 * 判断路由快照是否已符合部署目标：WEB_SCF + $LATEST + 路径透传 + 上游同名。
 * @param {Record<string, unknown> | undefined} route 路由快照条目
 * @param {string} name 函数名
 * @returns {boolean}
 */
export function isRouteAligned(route, name) {
    return route?.['UpstreamResourceType'] === 'WEB_SCF'
        && route?.['UpstreamResourceName'] === name
        && route?.['UpstreamResourceVersion'] === '$LATEST'
        && route?.['EnablePathTransmission'] === true
}
