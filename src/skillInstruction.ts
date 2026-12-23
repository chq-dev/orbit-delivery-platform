import {
  codingSkills,
  codingSkillsSource,
  organizationSkillManual,
  smeCommitSkill,
  smeDeliveryStageChain,
  smeModeSwitchDesignReference,
  smeSkillSpecialties,
} from './codingSkills'
import type { Repository, WorkItem } from './types'

export interface LocalSkillDeliveryContext {
  requirementBreakdown?: string
  designReference?: string
  defectNote?: string
  screenshotPaths?: string[]
}

const skillExecutionLoggingProtocol = [
  'Skill execution logging protocol: every time a Skill is actually executed in this run, print ORBIT_SKILL_EVENT lines to stdout at start and finish; do not invent events for Skills that did not run.',
  'ORBIT_SKILL_EVENT:{"phase":"start","skillKey":"...","skillName":"...","stage":"..."}',
  'ORBIT_SKILL_EVENT:{"phase":"finish","skillKey":"...","skillName":"...","stage":"...","status":"success|failed|skipped","detail":"...","evidence":"..."}',
  'A finish event must include a stable skillKey (for example aicr-commit) and status (success, failed, or skipped). evidence must identify a reviewable file, command, tool result, report path, or commit hash; a model statement alone is not evidence. Success without evidence is recorded as unknown.',
  'If a Skill is unavailable in this Codex session, record skipped or do not report it, and never mark it success. Each Skill execution must emit its own start and finish events.',
].join('\n')

export function buildLocalSkillInstruction(
  item: WorkItem,
  repository?: Repository,
  deliveryContext: LocalSkillDeliveryContext = {},
) {
  const workItemType = item.type === 'requirement' ? 'requirement' : 'defect'
  const externalReference = item.externalId ? `Feishu external ID: ${item.externalId}` : ''
  const requirementBreakdown =
    deliveryContext.requirementBreakdown?.trim() || item.requirementBreakdown?.trim() || ''
  const designReference =
    deliveryContext.designReference?.trim() || item.designReference?.trim() || ''
  const defectNote = deliveryContext.defectNote?.trim() || item.defectNote?.trim() || ''
  const screenshotPaths = (deliveryContext.screenshotPaths ?? []).filter(Boolean)
  const screenshotLabel = workItemType === 'defect' ? 'Defect screenshot files' : 'Design screenshot files'
  const localCheckout = repository?.localPath?.replace(/[\\/]+$/, '') || '/Users/chenhuaqu/sme/sme-main'
  const deviceType = repository?.deviceType ?? 'AC'
  const deviceUploadMethod = repository?.deviceUploadMethod ?? 'https'
  const deviceAddress = repository?.deviceAddress?.trim() || ''
  const deviceAccountId = repository?.deviceAccountId?.trim() || ''
  const configuredBuildCommand = repository?.localBuildCommand?.trim() || ''
  const configuredUploadCommand = repository?.deviceUploadCommand?.trim() || ''
  const phaseMarkerPath = `${localCheckout}/delivery-artifacts/${item.id}/.phase-current`
  const modeSwitchLddPath = `${localCheckout}/${smeModeSwitchDesignReference.relativePath}`
  const projectSkillPaths = smeCommitSkill.projectPaths
    .map((path) => `${localCheckout}/${path}`)
    .join('\n- ')
  return [
    `Use $rjcloud-local-delivery to deliver ${item.id} locally.`,
    '',
    `Project: ${repository?.name ?? 'sme-main'}`,
    `Repository: ${repository?.url ?? 'http://cloudgit.rj.link/sme/sme-main.git'}`,
    `Local checkout: ${repository?.localPath || 'configure in repository settings'}`,
    `Branch: ${item.branch}`,
    `Local device target: ${deviceType} via ${deviceUploadMethod.toUpperCase()}${deviceAddress ? ` at ${deviceAddress}` : ''}${deviceAccountId ? ` using device account ${deviceAccountId}` : ''}.`,
    `Work item: ${item.title}`,
    `Type: ${workItemType}`,
    externalReference,
    `Description: ${item.description}`,
    requirementBreakdown ? `Requirement breakdown:\n${requirementBreakdown}` : '',
    requirementBreakdown
      ? 'Treat the requirement breakdown as the operator-confirmed delivery scope. Derive acceptance criteria and the affected-module plan from it before editing code.'
      : '',
    designReference ? `Design reference: ${designReference}` : '',
    designReference
      ? 'Treat the design reference as the primary design input when it is readable. If it is a local file or directory, read it before writing the design report; do not ignore it or fabricate missing design content.'
      : '',
    defectNote ? `Defect note (operator supplied):\n${defectNote}` : '',
    defectNote
      ? 'Treat the defect note as operator-confirmed delivery scope and acceptance guidance. Combine it with the work item description and Feishu context before planning or editing code.'
      : '',
    screenshotPaths.length > 0
      ? `${screenshotLabel}:\n${screenshotPaths.map((path) => `- ${path}`).join('\n')}`
      : '',
    screenshotPaths.length > 0
      ? workItemType === 'defect'
        ? 'The defect screenshots are attached to this Codex run. Inspect every screenshot before planning or editing, and use them to reproduce and verify the reported behavior.'
        : 'The design screenshots are attached to this Codex run. Inspect every screenshot before planning or editing, and trace the implemented UI/behavior back to the visible requirements.'
      : '',
    'Domain: wireless router, AC/AP and switch device management (WLAN, VLAN/SVI, DHCP, PoE, firmware upgrade).',
    `SME skill manual: ${organizationSkillManual.name} (${organizationSkillManual.url}); baseline ${organizationSkillManual.baseline}.`,
    configuredBuildCommand || configuredUploadCommand
      ? `Configured local command override: build="${configuredBuildCommand || 'auto'}"; upload="${configuredUploadCommand || 'auto'}". Empty values mean resolve the command from the project package.json.`
      : 'No local command override is configured. For build/upload, resolve and execute the project-native commands instead of asking the operator for separate build and upload commands.',
    'SME project command discovery: read web/package.json for build/build:web and lua/tools/package.json for tar:ac|tar:ap|tar:switch (Lua) and myac|myap|mysw (Lua upload) or myacweb|myapweb|myswweb (Web upload). Invoke the project Yarn upload script directly and append the configured IP, port, username and password arguments so Orbit values override script defaults. The selected device account remains the credential source; never commit the account password or a new device address into package.json.',
    'Run project-native build commands before upload commands. Capture the exact command, exit code and relevant output in build-report.md or build.log; capture the upload result in upgrade-report.md or upgrade.log. Never claim a build or upload succeeded without a successful process exit and real evidence.',
    `Authoritative SME stage chain: ${smeDeliveryStageChain.map((entry) => `${entry.stage}=${entry.entry}`).join(' → ')}.`,
    `Stage handoffs: ${smeDeliveryStageChain.map((entry) => `${entry.stage}=${entry.artifact}`).join('; ')}.`,
    workItemType === 'defect'
      ? 'Use the stage entry that matches this work item. Do not skip defect analysis, implementation self-check, integration evidence, independent E2E evidence, or AICR review. A business LDD is not required for a defect fix.'
      : 'Use the stage entry that matches this work item. Do not skip the requirement card, design/case, implementation self-check, integration evidence, independent E2E evidence, or AICR review.',
    `Commit-stage skill: ${smeCommitSkill.invocation} (${smeCommitSkill.codexEntry} when the current Codex session exposes it). This coding run must not stage or commit; after it finishes, the local delivery runner starts a separate Codex pass that executes the commit skill and creates the local commit.`,
    'The /aicr-commit contract requires a staged review report for the current diff with approved: true before commit. Never commit .env* files, credentials, tokens, or other secrets; never use --force or an unauthorized amend; push only when the runner was invoked with --push and the user authorized the external write.',
    'Commit message follows the shared AICR title rules: 【缺陷修复】{id} {description} for defects, 【需求实现】{id} {description} for requirements, otherwise use 【工程】, 【AI】, 【国际化】, 【样式】, 【重构】, 【性能】, 【文档】 or 【NA】. Do not add a second feat:/fix: prefix.',
    `Read the project-provided AICR skill contract before relying on it; the sme-main copies are:\n- ${projectSkillPaths}`,
    'If /aicr-commit is not exposed in this Codex session, follow its contract manually and never claim that the skill ran.',
    'If a named organization skill is unavailable in the current Codex session, follow that stage contract manually and never claim the skill ran.',
    skillExecutionLoggingProtocol,
    `SME Web specialties (select only what the task needs): ${smeSkillSpecialties.web.join(', ')}.`,
    `SME Lua specialty: ${smeSkillSpecialties.lua.join(', ')}. SME local entries: ${smeSkillSpecialties.local.join(', ')}.`,
    `SME mode-switch LDD design reference: ${modeSwitchLddPath}`,
    `For mode-switch scope, read that LDD before design or coding and trace the change through: ${smeModeSwitchDesignReference.implementationPaths.join(', ')}. Keep the API -> service -> middle -> utils layering and cover GET/POST /api/mode-switch, menu registration, confirmation, unsupported-mode, and failure states described by the LDD. If the file is missing, report that instead of fabricating its content.`,
    'Design references and screenshots are implementation inputs, never acceptance evidence. Acceptance requires executed tests or other observed evidence.',
    'If the Codex session exposes a Feishu MCP server named "feishu", use it to read linked Feishu documents, Wiki pages, screenshots or messages needed for the requirement. Meegle work items remain platform-provided and authoritative; MCP output is supporting input, not acceptance evidence.',
    'If the Codex session exposes a Meegle MCP server named "meegle", use it for live requirement or defect detail lookup when the platform context is incomplete. The platform-provided work item remains authoritative for delivery scope; Meegle MCP output is not acceptance evidence.',
    `Organization skills: ${codingSkillsSource.name} @ ${codingSkillsSource.ref} (${codingSkillsSource.url}).`,
    'Use $rjcloud-local-delivery for RJ Cloud domain rules and local safety. $sdd is only an optional local orchestrator; the SME stage chain above is authoritative.',
    `Currently installed local skill chain: ${codingSkills
      .filter((skill) => !['sdd', 'design-to-l1', 'design-to-l2'].includes(skill.id))
      .map((skill) => `$${skill.id}`)
      .join(' → ')}.`,
    'Use $design-to-l1 or $design-to-l2 only when architecture knowledge also needs normalization.',
    '',
    'Work only in the configured local checkout. For web/ changes read web/AGENTS.md first; for lua/ changes read lua/AGENTS.md and preserve the api -> service -> middle -> utils layering.',
    workItemType === 'defect'
      ? 'Keep the whole workflow local. First analyze the defect reproduction conditions, expected behavior, affected modules, fix plan, compatibility, and regression risk.'
      : 'Keep the whole workflow local. First analyze the requirement and produce a development design report covering requirement interpretation, affected modules, implementation plan, compatibility, and test strategy.',
    workItemType === 'defect'
      ? `Run the delivery in two visible phases: defect analysis, then business coding. At the start of each phase write its name to ${phaseMarkerPath}: \`analysis\`, then \`coding\`. Also print \`LOCAL_DELIVERY_PHASE:analysis\` and \`LOCAL_DELIVERY_PHASE:coding\` when each phase starts. Do not write \`ldd\` or print \`LOCAL_DELIVERY_PHASE:ldd\` for a defect fix. The marker is progress telemetry only and is never delivery evidence.`
      : `Run the delivery in three visible phases: requirement analysis, business LDD generation (generate or update the LDD affected by this work item), then business coding. At the start of each phase write its name to ${phaseMarkerPath}: \`analysis\`, then \`ldd\`, then \`coding\`. Also print \`LOCAL_DELIVERY_PHASE:analysis\`, \`LOCAL_DELIVERY_PHASE:ldd\`, and \`LOCAL_DELIVERY_PHASE:coding\` when each phase starts. The marker is progress telemetry only and is never delivery evidence.`,
    workItemType === 'defect'
      ? 'Then implement the defect fix and targeted unit tests directly from the defect analysis, without generating or updating a business LDD.'
      : 'Then implement the code changes and targeted unit tests according to that design.',
    'Run integration validation next: project-native type checks, Lua module tests, static analysis, firmware/web build checks, and the narrowest useful regression. Produce an integration report with actual results, compatibility findings, and remaining risks.',
    'Do not create, stage, amend, or push Git commits. Leave validated code changes in the working tree; after checking the reports and real code changes, the local delivery runner runs a separate Codex pass that follows the /aicr-commit contract and creates the work-item commit.',
    'Build the artifact, run the authorized AC/AP or switch firmware upgrade and automated tests, then archive the test report with real evidence.',
    workItemType === 'defect'
      ? 'Store the integration report and test report under the project report directory (or delivery-artifacts/<work-item-id>/ if the project has no convention). Never fabricate report content or results.'
      : 'Store the design report, integration report, and test report under the project report directory (or delivery-artifacts/<work-item-id>/ if the project has no convention). Never fabricate report content or results.',
    'Do not open Git or Feishu web pages. Ask before a shared-branch change, production OTA, or any external write other than the configured acceptance push.',
  ]
    .filter((line, index, lines) => line !== '' || lines[index - 1] !== '')
    .join('\n')
}
