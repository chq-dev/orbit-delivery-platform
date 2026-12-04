import {
  CheckCircle2,
  ExternalLink,
  Hammer,
  LoaderCircle,
  RefreshCw,
  TriangleAlert,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { api } from '../api'
import type { ProjectBuild } from '../types'
import { Modal, StatusBadge } from './ui'

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

function timeLabel(value?: string): string {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? value
    : new Intl.DateTimeFormat('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      }).format(date)
}

function durationLabel(milliseconds: number): string {
  if (milliseconds < 1_000) return `${milliseconds} ms`
  return `${(milliseconds / 1_000).toFixed(1)} s`
}

export function ProjectBuildDialog({
  build,
  repositoryName,
  onClose,
  onUpdated,
}: {
  build: ProjectBuild | null
  repositoryName?: string
  onClose: () => void
  onUpdated?: (build: ProjectBuild) => void
}) {
  const [current, setCurrent] = useState<ProjectBuild | null>(build)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const requestId = useRef(0)
  const requestInFlight = useRef(false)

  useEffect(() => {
    setCurrent(build)
    setError('')
  }, [build])

  const refresh = async (silent = false, targetId = current?.id) => {
    if (!targetId || requestInFlight.current) return
    requestInFlight.current = true
    const currentRequestId = ++requestId.current
    if (!silent) setLoading(true)
    setError('')
    try {
      const next = await api.getProjectBuild(targetId)
      if (currentRequestId !== requestId.current) return
      setCurrent(next)
      onUpdated?.(next)
    } catch (nextError) {
      if (currentRequestId !== requestId.current) return
      setError(messageOf(nextError, '刷新编译状态失败'))
    } finally {
      if (currentRequestId === requestId.current) setLoading(false)
      requestInFlight.current = false
    }
  }

  useEffect(() => {
    if (!build) {
      requestId.current += 1
      return
    }
    void refresh(false, build.id)
  }, [build?.id])

  useEffect(() => {
    if (!current || (current.status !== 'queued' && current.status !== 'running')) return
    const timer = window.setInterval(() => {
      void refresh(true, current.id)
    }, 3_000)
    return () => window.clearInterval(timer)
  }, [current?.id, current?.status])

  if (!build || !current) return null
  const localBuild = current.result?.localBuild
  const jenkins = current.result?.jenkins
  const terminal = current.status === 'success' || current.status === 'failed'

  return (
    <Modal
      open
      onClose={onClose}
      title={`编译状态${repositoryName ? ` · ${repositoryName}` : ''}`}
      subtitle={`${current.mode === 'jenkins' ? 'Jenkins 远程编译' : '本地编译 + 设备上传'} · ${current.stage}`}
      size="md"
      footer={
        <>
          <span className="modal-footer-hint">
            {terminal
              ? `结束于 ${timeLabel(current.finishedAt)}`
              : '页面每 3 秒自动刷新一次编译状态'}
          </span>
          <div className="modal-footer-actions">
            <button
              className="btn btn-secondary"
              onClick={() => void refresh()}
              disabled={loading}
            >
              {loading ? <LoaderCircle size={15} className="spin" /> : <RefreshCw size={15} />}
              刷新状态
            </button>
            <button className="btn btn-primary" onClick={onClose}>
              关闭
            </button>
          </div>
        </>
      }
    >
      <div className={`project-build-status-hero project-build-${current.status}`}>
        <span className="project-build-status-icon">
          {(current.status === 'success' && <CheckCircle2 size={23} />) ||
            (current.status === 'failed' && <TriangleAlert size={23} />) ||
            (current.status === 'running' && <LoaderCircle size={23} className="spin" />) ||
            <Hammer size={23} />}
        </span>
        <div>
          <StatusBadge status={current.status} />
          <strong>{current.stage}</strong>
          <small>{current.message || current.error || '等待状态更新'}</small>
        </div>
      </div>

      {(error || current.refreshError) && (
        <div className="build-refresh-warning">
          <TriangleAlert size={15} />
          本次刷新失败，当前展示的是上次保存状态：{error || current.refreshError}
        </div>
      )}

      <div className="project-build-meta">
        <div>
          <small>开始时间</small>
          <strong>{timeLabel(current.startedAt)}</strong>
        </div>
        <div>
          <small>最后更新</small>
          <strong>{timeLabel(current.updatedAt)}</strong>
        </div>
        <div>
          <small>编译模式</small>
          <strong>{current.mode === 'jenkins' ? 'Jenkins' : '本地编译'}</strong>
        </div>
        <div>
          <small>构建编号</small>
          <strong>{jenkins?.buildNumber ? `#${jenkins.buildNumber}` : '—'}</strong>
        </div>
      </div>

      {current.mode === 'jenkins' ? (
        <div className="project-build-jenkins">
          <div className="build-job-summary">
            <span className="build-job-icon">
              <Hammer size={18} />
            </span>
            <div>
              <strong>{current.jobName || 'Jenkins 编译任务'}</strong>
              <small>{jenkins?.stage || current.stage}</small>
            </div>
            {jenkins?.durationMs !== undefined && (
              <span className="build-parameter-count">
                {durationLabel(jenkins.durationMs)}
              </span>
            )}
          </div>
          <div className="build-result-links">
            {current.queueUrl && (
              <a
                className="btn btn-secondary"
                href={current.queueUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                <ExternalLink size={14} /> 队列
              </a>
            )}
            {(current.buildUrl || jenkins?.buildUrl) && (
              <a
                className="btn btn-secondary"
                href={current.buildUrl || jenkins?.buildUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                <ExternalLink size={14} /> 构建详情
              </a>
            )}
            {current.jobUrl && (
              <a
                className="btn btn-secondary"
                href={current.jobUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                <ExternalLink size={14} /> Jenkins 任务
              </a>
            )}
          </div>
        </div>
      ) : localBuild ? (
        <div className="local-build-results">
          <div className="local-build-step-card">
            <div>
              <strong>1. 本地编译</strong>
              <span>
                退出码 {localBuild.build.exitCode} ·{' '}
                {durationLabel(localBuild.build.durationMs)}
              </span>
            </div>
            <code>{localBuild.build.command}</code>
            {localBuild.build.stdout && <pre>{localBuild.build.stdout}</pre>}
            {localBuild.build.stderr && <pre className="stderr">{localBuild.build.stderr}</pre>}
          </div>
          {localBuild.upload && (
            <div className="local-build-step-card">
              <div>
                <strong>2. 设备上传</strong>
                <span>
                  {localBuild.deviceType} · {localBuild.uploadMethod.toUpperCase()} ·{' '}
                  {localBuild.deviceAddress} · 退出码 {localBuild.upload.exitCode} ·{' '}
                  {durationLabel(localBuild.upload.durationMs)}
                </span>
              </div>
              <code>{localBuild.upload.command}</code>
              {localBuild.upload.stdout && <pre>{localBuild.upload.stdout}</pre>}
              {localBuild.upload.stderr && (
                <pre className="stderr">{localBuild.upload.stderr}</pre>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="build-state">
          {current.status === 'running' ? (
            <LoaderCircle size={22} className="spin" />
          ) : (
            <Hammer size={22} />
          )}
          <strong>{current.status === 'running' ? '正在执行本地编译' : '等待执行结果'}</strong>
          <p>执行客户端完成编译与设备上传后，这里会展示真实日志和退出码。</p>
        </div>
      )}
    </Modal>
  )
}
