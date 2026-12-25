export const meta = {
  name: 'build',
  description: 'Hikyaku の通し実行のビルド: 実装 → 検証 → レビュー → 直し を、サブエージェントの受け渡しで進める',
  whenToUse: '通し実行の build の段階で、hikyaku through input の出力を args に渡して起動する',
  phases: [
    { title: '実装', detail: 'ビルドごとに build-worker 1体。触るファイルが重ならないものは並行' },
    { title: '検証', detail: 'コミット・全体のテスト・セキュリティ専任が要るかの判定' },
    { title: 'レビュー', detail: 'ビルドごとに change-reviewer 1体。当たるときは security-reviewer を並行' },
    { title: '直し', detail: '重要度が高・中の指摘だけを直す' },
    { title: '2回目のレビュー', detail: '1回目に高の指摘があったときだけ、直しの差分を見る' },
  ],
}

// 入力は hikyaku through input が作る（scripts/lib/through-build.mts の BuildInput と組）。
//
// ユーザーに尋ねられないので、判断が要ることは stops に理由をつけて返す。答えは args.answers に入れ、resumeFromRunId で再開する。
// 再開は agent() の呼び出し順の先頭から照合されるので、終わったエージェントをやり直さないために次を守る。
//   - 止まるのは段（下の parallel）の終わりだけ。止まる理由があれば、後の段を始めない
//   - 答えは、答えを受けて新しく始めるエージェントの指示にだけ入れる（前の指示を変えない）
//   - ビルドごとに段を追い越させない（pipeline にすると、始まる順が実行のたびに変わる）
const input = typeof args === 'string' ? JSON.parse(args) : args
const answers = input.answers ?? {}
const AGENT = (name) => `${input.agentPrefix ?? 'hikyaku:'}${name}`

const text = { type: 'string' }
const list = (items) => ({ type: 'array', items })
const object = (properties, optional = []) => ({
  type: 'object', properties, additionalProperties: false, required: Object.keys(properties).filter((key) => !optional.includes(key)),
})
const DECISION = object({
  what: { ...text, description: 'ユーザーが決めること（要件の未達・設計と違える必要・範囲の変更・行き詰まり）' },
  tried: { ...text, description: '試したこと' },
  options: { ...text, description: '選択肢と、それぞれで失うもの' },
  recommendation: text,
})
const WORK = object({
  summary: { ...text, description: '結果を1行で' },
  files: { ...list(text), description: '変えた・足した・消したファイル（リポジトリルートから）' },
  criteria: list(object({ id: text, verifiedBy: { ...text, description: '確かめたテスト。確かめていなければ「未確認: 理由」' } })),
  deviations: { ...list(text), description: '設計や基準と違えた点・解釈で決めた点' },
  rejected: { ...list(object({ finding: text, reason: text })), description: '直さなかった指摘と理由。指摘を渡されていなければ空' },
  decisions: { ...list(DECISION), description: 'ユーザーの判断が無いと進められないこと。無ければ空' },
})
const CHECK = object({
  commit: { ...text, description: 'git rev-parse HEAD の出力' },
  passed: { type: 'boolean', description: '確かめるコマンドがすべて終了コード 0 だったか' },
  failure: { ...text, description: '落ちたときの出力の要る部分。通ったら空' },
  securityRequired: { type: 'boolean', description: 'diff facts の出力の required' },
  securityEvidence: { ...text, description: 'diff facts の出力の signals をそのまま' },
})
const level = { type: 'string', enum: ['高', '中', '低'] }
const REVIEW = object({
  findings: list(object({ severity: level, confidence: level, where: { ...text, description: 'ファイル:行' }, what: text, evidence: text, fix: { ...text, description: '直し方の方向' } })),
  unmet: { ...list(text), description: '満たしていない・確かめられない基準の番号と理由。2回目と専任のレビューでは空' },
})

const builds = new Map(input.builds.map((build) => [build.id, build]))
const reports = new Map(input.builds.map((build) => [build.id, { id: build.id, status: '未着手', files: [], criteria: [], deviations: [], openFindings: [], rejected: [] }]))
const stops = []
let agents = 0
const run = (prompt, options) => { agents += 1; return agent(prompt, options) }
const each = (items, start) => parallel(items.map((item) => () => start(item)))
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`
const lines = (items) => items.map((item) => `- ${item}`).join('\n')
const describe = (finding) => `[重要度 ${finding.severity}・確信度 ${finding.confidence}] ${finding.where} ${finding.what}（根拠: ${finding.evidence} / 直し方: ${finding.fix}）`

/** そのビルドの前提。同じビルドのエージェントには同じ文面を渡す */
const brief = (build) => [
  `目的: ${build.goal}`,
  `受け入れ基準: ${input.docs.stories}（担当: ${build.criteria.join(', ')}）`,
  `設計: ${input.docs.design.join('、')}`,
  ...(input.docs.rules.length === 0 ? [] : [`規約と制約: ${input.docs.rules.join('、')}`]),
  `範囲: ${build.scope.length === 0 ? '設計が触れるファイル' : build.scope.join(', ')}`,
  `確かめ方: ${input.tests}`,
].join('\n')

function merge(id, work) {
  const report = reports.get(id)
  report.files = [...new Set([...report.files, ...work.files])]
  for (const criterion of work.criteria) {
    report.criteria = [...report.criteria.filter((known) => known.id !== criterion.id), criterion]
  }
  report.deviations.push(...work.deviations)
  report.rejected.push(...work.rejected)
}

function stop(id, key, reason, detail) {
  reports.get(id).status = '止まった'
  stops.push({ build: id, answerKey: key, reason, detail })
}

/** 実装。判断が要ると返ったビルドは、答えがあれば続きを始め、無ければ止まる */
async function implement(ids) {
  phase('実装')
  const works = await each(ids, (id) => run(
    `${brief(builds.get(id))}${input.continuing ? '\n前の実行が途中で終わっている。作業ツリーにある変更を確かめ、足りないところから続ける' : ''}`,
    { label: `実装 ${id}`, phase: '実装', agentType: AGENT('build-worker'), effort: 'medium', schema: WORK },
  ))
  let pending = ids.map((id, index) => ({ id, work: works[index] }))
  for (let round = 1; pending.length > 0; round += 1) {
    const next = []
    for (const { id, work } of pending) {
      if (work === null) { stop(id, null, 'エージェントが終わらなかった（答えは要らない。再開するとやり直す）', ''); continue }
      merge(id, work)
      if (work.decisions.length === 0) continue
      const key = `${id}:実装:${round}`
      const answer = answers[key]
      if (answer === undefined) stop(id, key, 'ユーザーの判断が要る', work.decisions)
      else if (answer.action === 'accept') reports.get(id).deviations.push(`ユーザーが受け入れた: ${answer.text}`)
      else next.push({ id, work, answer })
    }
    const again = await each(next, ({ id, work, answer }) => run(
      `${brief(builds.get(id))}\n\n前の担当が作業ツリーに途中まで作り、次の判断をユーザーに求めた。答えに沿って続きを終える。\n判断: ${JSON.stringify(work.decisions)}\nユーザーの答え: ${answer.text}`,
      { label: `実装の続き ${id}`, phase: '実装', agentType: AGENT('build-worker'), effort: 'medium', schema: WORK },
    ))
    pending = next.map(({ id }, index) => ({ id, work: again[index] }))
  }
}

/** 検証。スクリプトはコマンドを実行できないので、作った本人ではないエージェント1体に、決まったコマンドの結果だけを返させる */
async function check(ids, since, name) {
  phase('検証')
  // 前の段の直しも、ここでコミットに入れる
  const files = [...new Set([...reports.values()].flatMap((report) => report.files))]
  return run(
    [
      '次のコマンドをリポジトリのルートで順に実行し、結果だけを返す。コードの調査・修正・評価はしない。失敗しても残りは実行する。',
      `1. git add -A -- ${files.map(quote).join(' ')} && git commit -qm ${quote(`${name}（${ids.join(', ')}）`)}（コミットするものが無ければそのままでよい）`,
      `2. ${input.tests}`,
      `3. ${input.cli} diff facts through ${input.cycle} --since ${since} --format security`,
      '4. git rev-parse HEAD',
    ].join('\n'),
    { label: `検証 ${ids.join(', ')}`, phase: '検証', effort: 'low', schema: CHECK },
  )
}

async function fix(targets) {
  const works = await each(targets, ({ id, items }) => run(
    `${brief(builds.get(id))}\n\n実装は作業ツリーにある。次の指摘の箇所を直し、テストを通し直す。確信度が低いものは、起きるかを確かめてから直す。誤りだと思う指摘は、直さずに rejected に理由を書く。\n${lines(items)}`,
    { label: `直し ${id}`, phase: '直し', agentType: AGENT('build-worker'), effort: 'medium', schema: WORK },
  ))
  targets.forEach(({ id }, index) => { if (works[index] !== null) merge(id, works[index]) })
  return works
}

/** 1つの段（触るファイルが重ならず、依存も片づいたビルド）を終わりまで進める。次の段の基準のコミットを返す */
async function wave(ids, since) {
  await implement(ids)
  if (stops.length > 0) return since

  let checked = await check(ids, since, '通し実行のビルド')
  if (checked === null) { for (const id of ids) stop(id, null, '検証のエージェントが終わらなかった（再開するとやり直す）', ''); return since }
  if (!checked.passed) {
    phase('直し')
    const works = await fix(ids.map((id) => ({ id, items: [`全体の検証が落ちた（自分の担当に関わるところだけ直す）: ${checked.failure}`] })))
    if (works.includes(null)) { ids.forEach((id, index) => { if (works[index] === null) stop(id, null, '直しのエージェントが終わらなかった（再開するとやり直す）', '') }); return since }
    checked = await check(ids, since, '検証で落ちたところの直し')
    if (checked === null || !checked.passed) {
      const key = `${ids.join('+')}:検証`
      if (answers[key]?.action === 'fix') await fix([{ id: ids[0], items: [`全体の検証が通らない: ${checked === null ? '' : checked.failure}`, `ユーザーの答え: ${answers[key].text}`] }])
      else if (answers[key] === undefined) { for (const id of ids) stop(id, key, '直しても検証が通らない', checked === null ? '' : checked.failure); return since }
    }
  }
  const commit = checked === null ? since : checked.commit

  phase('レビュー')
  const secure = input.security === true || (checked !== null && checked.securityRequired)
  const view = (id) => [
    `差分: git diff ${since}（未追跡のファイルを含む。対象は ${ids.length === 1 ? 'すべて' : `ビルド ${id} の変更: ${reports.get(id).files.join(', ')}`}）`,
    `差分の事実: ${input.cli} diff facts through ${input.cycle} --since ${since}`,
  ]
  const jobs = [
    ...ids.map((id) => ({ id, kind: 'change' })),
    ...(secure ? [{ id: ids[0], kind: 'security' }] : []),
  ]
  const reviews = await each(jobs, ({ id, kind }) => kind === 'security'
    ? run(
      [`差分: git diff ${since}（未追跡のファイルを含む）`, `当たった区分と場所: ${checked?.securityEvidence || '設計から、危険があると分かっている'}`, `設計: ${input.docs.design.join('、')}`].join('\n'),
      { label: `セキュリティ ${ids.join(', ')}`, phase: 'レビュー', agentType: AGENT('security-reviewer'), effort: 'high', schema: REVIEW },
    )
    : run(
      [brief(builds.get(id)), '', ...view(id), `作った側の申告: ${JSON.stringify({ deviations: reports.get(id).deviations, criteria: reports.get(id).criteria })}`, `セキュリティ: ${secure ? '専任が見る' : '含める'}`].join('\n'),
      { label: `レビュー ${id}`, phase: 'レビュー', agentType: AGENT('change-reviewer'), effort: 'high', schema: REVIEW },
    ))

  const found = new Map(ids.map((id) => [id, []]))
  jobs.forEach(({ id, kind }, index) => {
    const review = reviews[index]
    if (review === null) { stop(id, null, 'レビューのエージェントが終わらなかった（再開するとやり直す）', ''); return }
    for (const finding of review.findings) {
      // 専任の指摘は、そのファイルを変えたビルドに返す
      const owner = kind === 'change' ? id : (ids.find((candidate) => reports.get(candidate).files.some((file) => finding.where.startsWith(file))) ?? id)
      found.get(owner).push(finding)
    }
    for (const unmet of review.unmet) found.get(id).push({ severity: '高', confidence: '高', where: '受け入れ基準', what: unmet, evidence: 'レビュー', fix: '基準を満たす' })
  })
  if (stops.length > 0) return since

  for (const id of ids) reports.get(id).openFindings.push(...found.get(id).filter((finding) => finding.severity === '低').map(describe))
  const targets = ids
    .map((id) => ({ id, high: found.get(id).filter((finding) => finding.severity === '高').map(describe), middle: found.get(id).filter((finding) => finding.severity === '中').map(describe) }))
    .map((target) => ({ ...target, items: [...target.high, ...target.middle] }))
    .filter((target) => target.items.length > 0)
  if (targets.length > 0) {
    phase('直し')
    const works = await fix(targets)
    targets.forEach(({ id }, index) => {
      if (works[index] === null) stop(id, null, '直しのエージェントが終わらなかった（再開するとやり直す）', '')
      else if (works[index].decisions.length > 0 && answers[`${id}:直し`] === undefined) stop(id, `${id}:直し`, 'ユーザーの判断が要る', works[index].decisions)
      else if (works[index].decisions.length > 0) reports.get(id).deviations.push(`ユーザーの答え: ${answers[`${id}:直し`].text}`)
    })
    if (stops.length > 0) return since
    await fix(targets.filter(({ id }, index) => works[index].decisions.length > 0 && answers[`${id}:直し`].action === 'fix').map(({ id }) => ({ id, items: [`ユーザーの答えに沿って直す: ${answers[`${id}:直し`].text}`] })))

    const again = targets.map((target, index) => ({ ...target, work: works[index] })).filter((target) => target.high.length > 0)
    if (again.length > 0) {
      phase('2回目のレビュー')
      const seconds = await each(again, ({ id, high, work }) => run(
        [
          '2回目。直しの差分だけを対象にする。',
          `直しの差分: git diff ${commit} -- ${work.files.map(quote).join(' ')}（未追跡のファイルを含む）`,
          `前回の高の指摘:\n${lines(high)}`,
          `直さなかった指摘と理由: ${JSON.stringify(work.rejected)}`,
        ].join('\n'),
        { label: `2回目 ${id}`, phase: '2回目のレビュー', agentType: AGENT('change-reviewer'), effort: 'high', schema: REVIEW },
      ))
      again.forEach(({ id }, index) => {
        if (seconds[index] === null) { stop(id, null, '2回目のレビューのエージェントが終わらなかった（再開するとやり直す）', ''); return }
        const left = seconds[index].findings
        reports.get(id).openFindings.push(...left.filter((finding) => finding.severity !== '高').map(describe))
        const high = left.filter((finding) => finding.severity === '高').map(describe)
        if (high.length === 0) return
        const key = `${id}:レビュー`
        if (answers[key] === undefined) stop(id, key, '2回目のレビューでも重要度が高の指摘が残った', high)
        else reports.get(id).openFindings.push(...high.map((finding) => `${finding} → ユーザーの答え: ${answers[key].text}`))
      })
      if (stops.length > 0) return since
      // 答えが「直す」なら、答えに沿って1回直す。3回目のレビューは行わず、メインの検証で確かめる
      await fix(again.filter(({ id }) => answers[`${id}:レビュー`]?.action === 'fix').map(({ id }) => ({ id, items: [`ユーザーの答えに沿って直す: ${answers[`${id}:レビュー`].text}`] })))
    }
  }
  for (const id of ids) reports.get(id).status = '終えた'
  return commit
}

let since = input.base
for (const ids of input.waves) {
  since = await wave(ids, since)
  if (stops.length > 0) break
}
const result = { finished: stops.length === 0, agents, stops, builds: [...reports.values()] }
log(result.finished ? `終えました（エージェント ${agents} 体）` : `止まりました: ${stops.map((entry) => `${entry.build} ${entry.reason}`).join(' / ')}`)
return result
