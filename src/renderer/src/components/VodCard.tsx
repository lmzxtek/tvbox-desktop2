import type { MouseEvent, KeyboardEvent } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import type { Vod } from '@shared/types'
import { Poster } from '@/components/Poster'
import { useApp } from '@/store/useApp'
import { buildVodDetailPath, resolveSiteName } from '@/utils/detailRoute'

/**
 * 一张影片卡。搜索结果和首页内容位共用。
 *
 * 首页内容位给的是各站自己的原始列表（没有做跨站同名合并），所以这里
 * `alternatives` / `allSiteKeys` 都是可选的——没有就不显示「N 个源」那个标签。
 *
 * 点击用显式 navigate 而不完全依赖 <Link> 的默认锚点跳转：
 * 这样即使外层容器有点击处理、或 WebView 对锚点默认行为做了拦截，
 * 左键点击与触屏点按都能稳定进入详情页；Ctrl/Cmd/中键仍保留原生新窗口行为。
 */
export function VodCard({
  vod
}: {
  vod: Vod & { alternatives?: Vod[]; allSiteKeys?: string[] }
}): JSX.Element {
  const navigate = useNavigate()
  const sites = useApp.getState().sites
  const target = buildVodDetailPath(vod, sites)
  const siteName = resolveSiteName(vod, sites)
  const altNames = (vod.alternatives ?? []).map((a) => resolveSiteName(a, sites)).filter(Boolean)
  const altCount = vod.allSiteKeys?.length ?? 1

  function goDetail(): void {
    if (target) {
      navigate(target)
    } else {
      // 站点返回的条目缺 vod_id/siteKey 时给明确反馈，而不是点下去毫无反应
      useApp.getState().notify(`「${vod.vod_name || '该影片'}」缺少详情标识，无法打开详情`, 'warn')
    }
  }

  function onClick(e: MouseEvent<HTMLAnchorElement>): void {
    // 修饰键 / 非主键交给浏览器原生处理（新标签页、新窗口）
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    e.preventDefault()
    e.stopPropagation()
    goDetail()
  }

  function onKeyDown(e: KeyboardEvent<HTMLAnchorElement>): void {
    // Enter 由 <a> 原生触发 click；空格键显式补上，方便键盘与无障碍操作
    if (e.key !== ' ') return
    e.preventDefault()
    e.stopPropagation()
    goDetail()
  }

  return (
    <Link
      className="vod-card"
      to={target || '#'}
      onClick={onClick}
      onKeyDown={onKeyDown}
      data-site-key={vod.siteKey}
      data-vod-id={vod.vod_id}
      aria-disabled={!target}
      aria-label={`查看影片详情：${vod.vod_name}`}
    >
      <Poster src={vod.vod_pic} name={vod.vod_name} />
      <div className="vod-card-body">
        <div className="vod-card-title" title={vod.vod_name}>
          {vod.vod_name}
        </div>
        <div className="vod-card-meta">
          {vod.vod_remarks ? <span className="vod-card-remarks">{vod.vod_remarks}</span> : null}
          {vod.vod_score && Number(vod.vod_score) > 0 ? (
            <span className="vod-card-score">{vod.vod_score}</span>
          ) : null}
        </div>
      </div>
      <div className="vod-card-footer">
        {siteName ? (
          <span className="tag tag-outline" title={altNames.join('、') || siteName}>
            {siteName}
          </span>
        ) : null}
        {altCount > 1 ? (
          <span className="tag tag-accent" title={`可切换片源：${altNames.join('、') || '多个站点'}`}>
            {altCount} 个源
          </span>
        ) : null}
      </div>
    </Link>
  )
}
