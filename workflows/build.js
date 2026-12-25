export const meta = {
  name: 'build',
  description: 'Hikyaku の通し実行と patch のビルド: 実装 → 検証 → レビュー → 直し を、サブエージェントの受け渡しで進める',
  whenToUse: '通し実行と patch の build の段階で、hikyaku build input の出力を args に渡して起動する。ユーザーが引数なしで呼んだら起動せず、/hikyaku:planner から始めるよう伝える',
  phases: [
    { title: '実装', detail: 'ビルドごとに build-worker 1体。触るファイルが重ならないものは並行' },
    { title: '検証', detail: 'コミット・全体のテスト・セキュリティ専任が要るかの判定' },
    { title: 'レビュー', detail: 'ビルドごとに change-reviewer 1体。当たるときは security-reviewer を並行' },
    { title: '直し', detail: '重要度が高・中の指摘と、数行で直せる低を直し、検証をもう1回通す' },
    { title: '2回目のレビュー', detail: '1回目に高の指摘があったときだけ、直しの差分を見る' },
  ],
}

// 入力は hikyaku build input が作る（scripts/lib/through-build.mts の BuildInput と組）。
//
// ユーザーに尋ねられないので、判断が要ることは stops に理由をつけて返す。答えは args.answers に入れ、resumeFromRunId で再開する。
// 再開は agent() の呼び出し順の先頭から照合されるので、終わったエージェントをやり直さないために次を守る。
//   - 止まるのは段（下の parallel）の終わりだけ。止まる理由があれば、後の段を始めない
//   - 答えは、答えを受けて新しく始めるエージェントの指示にだけ入れる（前の指示を変えない）
//   - ビルドごとに段を追い越させない（pipeline にすると、始まる順が実行のたびに変わる）
const started = readInput(args)
if (started.reason !== undefined) {
  log(`何も起動していません: ${started.reason}`)
  return { started: false, reason: started.reason, next: 'エージェントは起動していない。hikyaku build input の出力の args を、そのまま JSON の値で渡して起動し直す。ユーザーが直接呼んだなら、/hikyaku:planner から始めるよう伝える' }
}
const input = started.input
const answers = input.answers ?? {}
const AGENT = (name) => `${input.agentPrefix ?? 'hikyaku:'}${name}`

const text = { type: 'string' }
const list = (items) => ({ type: 'array', items })
const object = (properties, optional = []) => ({
  type: 'object', properties, additionalProperties: false, required: Object.keys(properties).filter((key) => !optional.includes(key)),
})
const DECISION = object({
  what: { ...text, description: 'ユーザーが決めること（要件の未達・設計と違える必要・範囲の変更・行き詰まり）。2文まで' },
  tried: { ...text, description: '試したこと。800 字まで' },
  options: { ...text, description: '選択肢と、それぞれで失うもの。800 字まで' },
  recommendation: { ...text, description: '推奨と理由。2文まで' },
})
const WORK = object({
  files: { ...list(text), description: '変えた・足した・消したファイル（リポジトリルートから）' },
  deviations: { ...list(text), description: '設計や基準と違えた点・解釈で決めた点。1件2文まで' },
  rejected: { ...list(object({ id: { ...text, description: '指摘の番号（F1 など）' }, reason: { ...text, description: '直さなかった理由。2文まで' } })), description: '直さなかった指摘。指摘を渡されていなければ空' },
  decisions: { ...list(DECISION), description: 'ユーザーの判断が無いと進められないこと。無ければ空' },
})
const CHECK = object({
  commit: { ...text, description: 'git rev-parse HEAD の出力' },
  passed: { type: 'boolean', description: '2 と 3 のコマンドがどちらも終了コード 0 だったか' },
  failure: { ...text, description: '落ちたときの、失敗が分かる部分の出力。末尾 40 行まで。通ったら空' },
  securityRequired: { type: 'boolean', description: 'diff facts の出力の required' },
  securityEvidence: { ...text, description: 'diff facts の出力の signals をそのまま' },
})
const level = { type: 'string', enum: ['高', '中', '低'] }
const REVIEW = object({
  findings: list(object({ severity: level, confidence: level, where: { ...text, description: 'ファイル:行' }, what: { ...text, description: 'どの入力・状態で何が起きるか。2文まで' }, evidence: { ...text, description: '辿ったコードか、動かした結果。800 字まで' }, fix: { ...text, description: '直し方の方向。2文まで' } })),
  unmet: { ...list(text), description: '満たしていない・確かめられない基準の番号と理由（1件1文）。2回目と専任のレビューでは空' },
})

const builds = new Map(input.builds.map((build) => [build.id, build]))
const reports = new Map(input.builds.map((build) => [build.id, { id: build.id, status: '未着手', files: [], deviations: [], openFindings: [], rejected: [] }]))
const stops = []
let agents = 0
const run = (prompt, options) => { agents += 1; return agent(prompt, options) }
const each = (items, start) => parallel(items.map((item) => () => start(item)))
/** 読むだけのエージェントは、終わらなければその場で1回だけやり直す（書き込む build-worker は、途中の作業ツリーに同じ指示を重ねないよう対象にしない） */
const read = async (prompt, options) => (await run(prompt, options)) ?? run(prompt, { ...options, label: `${options.label}:やり直し` })
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`
const lines = (items) => items.map((item) => `- ${item}`).join('\n')
const isCommit = (value) => typeof value === 'string' && /^[0-9a-f]{7,64}$/.test(value)

/** 次の指示とメインに載る文字列の上限。欄の description にも書く。切ったら log に出す */
const LIMITS = { short: 300, text: 800, output: 4000 }
function cut(value, limit, where, keep = 'head') {
  if (value.length <= limit) return value
  log(`長いので切りました: ${where}（${value.length} 字 → ${limit} 字）`)
  return keep === 'tail' ? `（前略）${value.slice(-limit)}` : `${value.slice(0, limit)}（後略）`
}
/** 指摘の番号。直さなかった指摘は番号で返させ、元の指摘の1行に戻す */
const numbered = new Map()
const number = (finding) => {
  const id = `F${numbered.size + 1}`
  numbered.set(id, `[重要度 ${finding.severity}] ${finding.where} ${finding.what}`)
  return { ...finding, id }
}
const describe = (finding) => `${finding.id} ${detail(finding)}`
const detail = (finding) => `[重要度 ${finding.severity}・確信度 ${finding.confidence}] ${finding.where} ${finding.what}（根拠: ${finding.evidence} / 直し方: ${finding.fix}）`

/** そのビルドの前提。同じビルドのエージェントには同じ文面を渡す */
const brief = (build) => [
  `目的: ${build.goal}`,
  `受け入れ基準: ${input.docs.stories}（担当: ${build.criteria.join(', ')}）`,
  ...(input.docs.design.length === 0 ? [] : [`設計: ${input.docs.design.join('、')}`]),
  ...(input.docs.rules.length === 0 ? [] : [`規約と制約: ${input.docs.rules.join('、')}`]),
  `範囲: ${build.scope.length === 0 ? '受け入れ基準と設計が触れるファイル' : build.scope.join(', ')}`,
  `確かめ方: ${input.tests}`,
].join('\n')

/**
 * ほかのビルドの担当の基準。レビューに渡して、まだ作っていないことを未達と数えさせない。自分の担当にもある基準は入れない
 */
const elsewhere = (id) => {
  const own = builds.get(id).criteria
  const turn = (target) => input.waves.findIndex((ids) => ids.includes(target))
  return input.builds.filter((build) => build.id !== id).map((build) => ({
    id: build.id, goal: build.goal, criteria: build.criteria.filter((criterion) => !own.includes(criterion)),
    when: turn(build.id) > turn(id) ? '後の段で作る' : turn(build.id) === turn(id) ? '並行して別の担当が作っている' : '前の段で作った',
  })).filter((build) => build.criteria.length > 0)
}
const assigned = (id) => {
  const others = elsewhere(id).filter((build) => build.when !== '前の段で作った')
  return others.length === 0 ? [] : [`担当の外の基準（この差分に無くてよい。未達・不足として挙げない）:\n${lines(others.map((build) => `${build.criteria.join(', ')} — ${build.when}（${build.id}: ${build.goal}）`))}`]
}

/** 書く側にだけ渡す。基準ごとの確認は、返り値に入れずに記録させ、PR の表は pr body が作る（メインの文脈を通さないため） */
const task = (id) => `${brief(builds.get(id))}\n基準ごとの確認の記録: ${input.commands.criteria} --build ${id} --record （標準入力に、担当の基準ごとに1行「<基準の番号>: \`tests/…\` の「テスト名」」。確かめていなければ「<基準の番号>: 未確認: 理由」。直しでテストを変えたら、その基準を書き直す）`

function merge(id, received) {
  const at = (field) => `${id} の ${field}`
  const work = {
    ...received,
    deviations: received.deviations.map((item) => cut(item, LIMITS.short, at('deviations'))),
    rejected: received.rejected.map((item) => ({ finding: numbered.get(item.id) ?? cut(item.id, LIMITS.short, at('rejected')), reason: cut(item.reason, LIMITS.short, at('rejected')) })),
    decisions: received.decisions.map((item) => Object.fromEntries(Object.entries(item).map(([field, value]) => [field, cut(value, LIMITS.text, at('decisions'))]))),
  }
  const report = reports.get(id)
  report.files = [...new Set([...report.files, ...work.files])]
  report.deviations.push(...work.deviations)
  report.rejected.push(...work.rejected)
  return work
}

function stop(id, key, reason, detail) {
  reports.get(id).status = '止まった'
  stops.push({ build: id, answerKey: key, reason, detail })
}

/** 実装。判断が要ると返ったビルドは、答えがあれば続きを始め、無ければ止まる */
async function implement(ids) {
  phase('実装')
  const works = await each(ids, (id) => run(
    `${task(id)}${input.continuing ? '\n前の実行が途中で終わっている。作業ツリーにある変更を確かめ、足りないところから続ける' : ''}`,
    { label: `実装 ${id}`, phase: '実装', agentType: AGENT('build-worker'), effort: 'medium', schema: WORK },
  ))
  let pending = ids.map((id, index) => ({ id, work: works[index] }))
  for (let round = 1; pending.length > 0; round += 1) {
    const next = []
    for (const { id, work: received } of pending) {
      if (received === null) { stop(id, null, 'エージェントが終わらなかった（答えは要らない。再開するとやり直す）', ''); continue }
      const work = merge(id, received)
      if (work.decisions.length === 0) continue
      const key = `${id}:実装:${round}`
      const answer = answers[key]
      if (answer === undefined) stop(id, key, 'ユーザーの判断が要る', work.decisions)
      else if (answer.action === 'accept') reports.get(id).deviations.push(`ユーザーが受け入れた: ${answer.text}`)
      else next.push({ id, work, answer })
    }
    const again = await each(next, ({ id, work, answer }) => run(
      `${task(id)}\n\n前の担当が作業ツリーに途中まで作り、次の判断をユーザーに求めた。答えに沿って続きを終える。\n判断: ${JSON.stringify(work.decisions)}\nユーザーの答え: ${answer.text}`,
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
  const checked = await read(
    [
      `1. git add -A -- ${files.map(quote).join(' ')} && git commit -qm ${quote(`${name}（${ids.join(', ')}）`)}（コミットするものが無ければそのままでよい）`,
      `2. ${input.tests}`,
      `3. ${input.commands.criteria} --build ${ids.join(',')} --check`,
      `4. ${input.commands.facts} --since ${since} --format security`,
      '5. git rev-parse HEAD',
    ].join('\n'),
    { label: `検証 ${ids.join(', ')}`, phase: '検証', agentType: AGENT('build-checker'), effort: 'low', schema: CHECK },
  )
  if (checked === null) return null
  if (!isCommit(checked.commit)) log(`検証が返したコミットを読めないので、段の前のコミットを基準にします: ${cut(checked.commit, 40, 'commit')}`)
  return {
    ...checked,
    commit: isCommit(checked.commit) ? checked.commit : since,
    failure: cut(checked.failure, LIMITS.output, '検証の failure', 'tail'),
    securityEvidence: cut(checked.securityEvidence, LIMITS.output, '検証の securityEvidence'),
  }
}

/** レビューの結果を、上限で切って受け取る */
async function review(prompt, options) {
  const result = await read(prompt, { phase: 'レビュー', effort: 'high', schema: REVIEW, ...options })
  if (result === null) return null
  const field = (value, limit) => cut(value, limit, `${options.label} の指摘`)
  return {
    findings: result.findings.map((finding) => ({ ...finding, where: field(finding.where, LIMITS.short), what: field(finding.what, LIMITS.short), evidence: field(finding.evidence, LIMITS.text), fix: field(finding.fix, LIMITS.short) })),
    unmet: result.unmet.map((item) => field(item, LIMITS.short)),
  }
}

async function fix(targets) {
  if (targets.length === 0) return []
  phase('直し')
  const works = await each(targets, ({ id, items }) => run(
    `${task(id)}\n\n実装は作業ツリーにある。次の指摘の箇所を直し、テストを通し直す。確信度が低いものは、起きるかを確かめてから直す。重要度が低のものは、範囲の中で数行で直せるものだけ直す。直さないもの（誤りだと思う・大きい・範囲の外）は、番号と理由を rejected に書く。\n${lines(items)}`,
    { label: `直し ${id}`, phase: '直し', agentType: AGENT('build-worker'), effort: 'medium', schema: WORK },
  ))
  return works.map((work, index) => {
    if (work === null) { stop(targets[index].id, null, '直しのエージェントが終わらなかった（再開するとやり直す）', ''); return null }
    return merge(targets[index].id, work)
  })
}

/** 答えを受けた直しでも残った判断。もう一度は止まらず、PR に並べる */
const leftover = (ids, works) => works.forEach((work, index) => {
  for (const decision of work?.decisions ?? []) reports.get(ids[index]).deviations.push(`直しのあとも判断が残っている: ${decision.what}`)
})

/** コミットして検証を通す。落ちたら1回だけ直し、それでも落ちればユーザーに上げる。直しを、検証を通さずに終えないために、書いたあとは必ずここを通る */
async function verified(ids, since, name, key) {
  let checked = await check(ids, since, name)
  for (let round = 0; checked !== null && !checked.passed; round += 1) {
    const failure = `全体の検証が落ちた: ${checked.failure}`
    if (round === 0) await fix(ids.map((id) => ({ id, items: [`${failure}（自分の担当に関わるところだけ直す）`] })))
    else {
      const answerKey = `${ids.join('+')}:${key}:${round}`
      const answer = answers[answerKey]
      if (answer === undefined) { for (const id of ids) stop(id, answerKey, '直しても検証が通らない', checked.failure); return null }
      if (answer.action === 'accept') { for (const id of ids) reports.get(id).deviations.push(`検証が通らないまま、ユーザーが受け入れた: ${answer.text}`); return checked }
      leftover([ids[0]], await fix([{ id: ids[0], items: [failure, `ユーザーの答え: ${answer.text}`] }]))
    }
    if (stops.length > 0) return null
    checked = await check(ids, since, '検証で落ちたところの直し')
  }
  if (checked === null) for (const id of ids) stop(id, null, '検証のエージェントが終わらなかった（再開するとやり直す）', '')
  return checked
}

/** 1つの段（触るファイルが重ならず、依存も片づいたビルド）を終わりまで進める。次の段の基準のコミットを返す */
async function wave(ids, since) {
  await implement(ids)
  if (stops.length > 0) return since

  const built = await verified(ids, since, `${input.unit} のビルド`, '検証')
  if (built === null) return since
  const { commit } = built

  phase('レビュー')
  const secure = input.security === true || built.securityRequired
  const view = (id) => [
    `差分: git diff ${since}（未追跡のファイルを含む。対象は ${ids.length === 1 ? 'すべて' : `ビルド ${id} の変更: ${reports.get(id).files.join(', ')}`}）`,
    `差分の事実: ${input.commands.facts} --since ${since}`,
  ]
  const jobs = [
    ...ids.map((id) => ({ id, kind: 'change' })),
    ...(secure ? [{ id: ids[0], kind: 'security' }] : []),
  ]
  const reviews = await each(jobs, ({ id, kind }) => kind === 'security'
    ? review(
      [`差分: git diff ${since}（未追跡のファイルを含む）`, `当たった区分と場所: ${built.securityEvidence || '設計から、危険があると分かっている'}`, ...(input.docs.design.length === 0 ? [] : [`設計: ${input.docs.design.join('、')}`])].join('\n'),
      { label: `セキュリティ ${ids.join(', ')}`, agentType: AGENT('security-reviewer') },
    )
    : review(
      [brief(builds.get(id)), ...assigned(id), '', ...view(id), `作った側の申告: 違えた点 ${JSON.stringify(reports.get(id).deviations)}。基準ごとの確認は ${input.commands.criteria} --build ${id}`, `セキュリティ: ${secure ? '専任が見る' : '含める'}`].join('\n'),
      { label: `レビュー ${id}`, agentType: AGENT('change-reviewer') },
    ))

  const found = new Map(ids.map((id) => [id, []]))
  jobs.forEach(({ id, kind }, index) => {
    const review = reviews[index]
    if (review === null) { stop(id, null, 'レビューのエージェントが終わらなかった（再開するとやり直す）', ''); return }
    for (const finding of review.findings) {
      // 専任の指摘は、そのファイルを変えたビルドに返す
      const owner = kind === 'change' ? id : (ids.find((candidate) => reports.get(candidate).files.some((file) => finding.where.startsWith(file))) ?? id)
      found.get(owner).push(number(finding))
    }
    const others = elsewhere(id).filter((build) => build.when !== '前の段で作った').flatMap((build) => build.criteria)
    for (const unmet of review.unmet) {
      const ids = unmet.match(/(?:US|P)-\d+\.\d+/g) ?? []
      if (ids.length > 0 && ids.every((criterion) => others.includes(criterion))) { log(`担当の外の基準なので、${id} の未達に数えません: ${ids.join(', ')}`); continue }
      found.get(id).push(number({ severity: '高', confidence: '高', where: '受け入れ基準', what: unmet, evidence: 'レビュー', fix: '基準を満たす' }))
    }
  })
  if (stops.length > 0) return since

  // 低も、文脈を持つ build-worker に渡す（メインが直すと、コードを読む量が増え、直しが誰の目も通らない）
  const bySeverity = (id) => ['高', '中', '低'].flatMap((severity) => found.get(id).filter((finding) => finding.severity === severity))
  const targets = ids
    .map((id) => ({ id, high: found.get(id).filter((finding) => finding.severity === '高').map(describe), items: bySeverity(id).map(describe) }))
    .filter((target) => target.items.length > 0)
  if (targets.length === 0) return finish(ids, commit)

  const works = await fix(targets)
  if (stops.length > 0) return since
  const asked = targets.filter((_, index) => works[index].decisions.length > 0)
  for (const { id } of asked) {
    const answer = answers[`${id}:直し`]
    if (answer === undefined) stop(id, `${id}:直し`, 'ユーザーの判断が要る', works[targets.findIndex((target) => target.id === id)].decisions)
    else reports.get(id).deviations.push(`ユーザーの答え: ${answer.text}`)
  }
  if (stops.length > 0) return since
  const answered = asked.filter(({ id }) => answers[`${id}:直し`].action === 'fix')
  leftover(answered.map(({ id }) => id), await fix(answered.map(({ id }) => ({ id, items: [`ユーザーの答えに沿って直す: ${answers[`${id}:直し`].text}`] }))))
  if (stops.length > 0) return since

  const fixed = await verified(targets.map(({ id }) => id), commit, 'レビューの指摘の直し', '直しの検証')
  if (fixed === null) return since
  if (fixed.securityRequired && !secure) for (const { id } of targets) reports.get(id).deviations.push('直しの差分がセキュリティの区分に当たった（専任のレビューは見ていない）')

  const again = targets.map((target, index) => ({ ...target, work: works[index] })).filter((target) => target.high.length > 0)
  if (again.length === 0) return finish(ids, fixed.commit)
  phase('2回目のレビュー')
  const seconds = await each(again, ({ id, high, work }) => review(
    [
      '2回目。直しの差分だけを対象にする。',
      ...assigned(id),
      `直しの差分: git diff ${commit} -- ${reports.get(id).files.map(quote).join(' ')}（未追跡のファイルを含む）`,
      `前回の高の指摘:\n${lines(high)}`,
      `直さなかった指摘と理由: ${JSON.stringify(work.rejected)}`,
    ].join('\n'),
    { label: `2回目 ${id}`, phase: '2回目のレビュー', agentType: AGENT('change-reviewer') },
  ))
  again.forEach(({ id }, index) => {
    if (seconds[index] === null) { stop(id, null, '2回目のレビューのエージェントが終わらなかった（再開するとやり直す）', ''); return }
    const left = seconds[index].findings
    reports.get(id).openFindings.push(...left.filter((finding) => finding.severity !== '高').map(detail))
    const high = left.filter((finding) => finding.severity === '高').map(detail)
    if (high.length === 0) return
    const key = `${id}:レビュー`
    if (answers[key] === undefined) stop(id, key, '2回目のレビューでも重要度が高の指摘が残った', high)
    else reports.get(id).openFindings.push(...high.map((finding) => `${finding} → ユーザーの答え: ${answers[key].text}`))
  })
  if (stops.length > 0) return since
  // 答えが「直す」なら、答えに沿って1回直す。3回目のレビューは行わず、検証で確かめる
  const last = again.filter(({ id }) => answers[`${id}:レビュー`]?.action === 'fix').map(({ id }) => id)
  if (last.length === 0) return finish(ids, fixed.commit)
  leftover(last, await fix(last.map((id) => ({ id, items: [`ユーザーの答えに沿って直す: ${answers[`${id}:レビュー`].text}`] }))))
  if (stops.length > 0) return since
  const settled = await verified(last, fixed.commit, '2回目の指摘の直し', '2回目の直しの検証')
  return settled === null ? since : finish(ids, settled.commit)
}

function finish(ids, commit) {
  for (const id of ids) reports.get(id).status = '終えた'
  return commit
}

let since = input.base
for (const ids of input.waves) {
  since = await wave(ids, since)
  if (stops.length > 0) break
}
/** メインが次にすること。止まった理由ごとに1つ */
function nextStep() {
  if (stops.length === 0) return '検証へ進む（手順書の「確かめる」）'
  const keys = [...new Set(stops.map((entry) => entry.answerKey).filter((key) => key !== null))]
  const asks = keys.length === 0 ? [] : [`stops の reason と detail を問いの形にしてユーザーに尋ね、答えを記録する。同じ args の answers に ${keys.map((key) => `"${key}": {"action": "fix"|"accept", "text": "<ユーザーの答え>"}`).join('、')} を足す`]
  const dead = stops.some((entry) => entry.answerKey === null) ? ['終わらなかったエージェントは、再開すればやり直される。同じところで2回続けて止まったら、理由を示してユーザーに尋ねる'] : []
  return [...asks, ...dead, '同じ name に resumeFromRunId を添えて再開する（args のほかの値は変えない）'].join('。')
}

/**
 * メインに返す報告。返り値は起動した側の文脈に最後まで残り、約 12KB を超えると通知で切られて読み直しになるので、収まるまで1件ずつを縮める。
 * 件数は減らさない（直さなかったことを、黙って落とさないため）。変えたファイルは diff facts、基準ごとの確認は build criteria で見られる
 */
function summaries() {
  const bytes = (value) => [...JSON.stringify(value)].reduce((sum, letter) => sum + (letter.codePointAt(0) > 0x7f ? 3 : 1), 0)
  const line = (value, limit) => (value.length <= limit ? value : `${value.slice(0, limit)}…`)
  const make = (limit) => [...reports.values()].map(({ id, status, deviations, openFindings, rejected }) => ({
    id, status,
    deviations: deviations.map((item) => line(item, limit)),
    openFindings: openFindings.map((item) => line(item, limit)),
    rejected: rejected.map((item) => ({ finding: line(item.finding, limit), reason: line(item.reason, limit) })),
  }))
  for (const limit of [200, 120, 80]) {
    const builds = make(limit)
    if (bytes(builds) <= 8000 || limit === 80) {
      if (JSON.stringify(builds) !== JSON.stringify(make(Infinity))) log(`報告の各行を ${limit} 字までに縮めました（全文は実行の記録にある）`)
      return builds
    }
  }
}

const result = { started: true, finished: stops.length === 0, next: nextStep(), agents, stops, builds: summaries() }
log(result.finished ? `終えました（エージェント ${agents} 体）` : `止まりました: ${stops.map((entry) => `${entry.build} ${entry.reason}`).join(' / ')}`)
return result

/** args を確かめる。壊れた入力でエージェントを起動しないため */
function readInput(raw) {
  if (raw === undefined || raw === null || raw === '') return { reason: 'args がありません' }
  let value = raw
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw) } catch { return { reason: 'args を JSON として読めません' } }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { reason: 'args がオブジェクトではありません' }
  const filled = (item) => typeof item === 'string' && item.trim() !== ''
  const missing = ['unit', 'tests'].filter((key) => !filled(value[key]))
  if (!filled(value.commands?.criteria) || !filled(value.commands?.facts)) missing.push('commands')
  if (!(typeof value.base === 'string' && /^[0-9a-f]{7,64}$/.test(value.base))) missing.push('base（コミット ID）')
  if (!filled(value.docs?.stories) || !Array.isArray(value.docs?.design) || !Array.isArray(value.docs?.rules)) missing.push('docs')
  const planned = Array.isArray(value.builds) ? value.builds : []
  if (planned.length === 0 || planned.some((build) => !filled(build?.id) || !filled(build.goal) || !Array.isArray(build.criteria) || !Array.isArray(build.scope))) missing.push('builds')
  const order = Array.isArray(value.waves) && value.waves.every(Array.isArray) ? value.waves.flat() : []
  if (order.length !== planned.length || planned.some((build) => !order.includes(build?.id))) missing.push('waves')
  return missing.length === 0 ? { input: value } : { reason: `args に足りない・読めない値があります: ${missing.join(', ')}` }
}
