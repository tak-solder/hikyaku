export const meta = {
  name: 'build',
  description: 'Hikyaku の通し実行と patch のビルド: 実装 → 検証 → レビュー → 直し を、サブエージェントの受け渡しで進める',
  whenToUse: '通し実行と patch の build の段階で、hikyaku build input の出力を args に渡して起動する。ユーザーが引数なしで呼んだら起動せず、/hikyaku:cycle から始めるよう伝える',
  phases: [
    { title: '実装', detail: 'ビルドごとに build-worker 1体。触るファイルが重ならないものは並行。実行するのは範囲のテストだけ' },
    { title: '検証', detail: 'コミット・全体のテスト・セキュリティ専任が要るかの判定を、1つのコマンド（build check）で行う。全体のテストを流すのはここだけ' },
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
  return { started: false, reason: started.reason, next: 'エージェントは起動していない。hikyaku build input の出力の args を、そのまま JSON の値で渡して起動し直す。ユーザーが直接呼んだなら、/hikyaku:cycle から始めるよう伝える' }
}
const input = started.input
/** 答え。args には「fix Q13」のように動きと番号だけが載り、本文は控えのファイルにある（本文を載せると、起動・完了の通知・再開のたびに全部の答えが積もるため） */
const AI_KEY = 'AI の答え'
/** AI が尋ねずに決めた答えの番号（サイクル）。レビューが同意の在処として挙げても、同意に数えない */
const AI_ANSWERED = new Set(String((input.answers ?? {})[AI_KEY] ?? '').split(' ').filter((ref) => ref !== ''))
const answers = Object.fromEntries(Object.entries(input.answers ?? {}).filter(([key]) => key !== AI_KEY).map(([key, value]) => {
  const [action, ...refs] = String(value).split(' ')
  return [key, { action, refs: refs.join(' ') }]
}))
/**
 * 答えを引く。答えがあるのは、前の実行がここで止まって、それまでの報告をメインに返し終えているとき。なので、ここまでの分は
 * 今回の返り値に入れない（段の数だけ、同じ報告がメインの文脈に積もるため）。
 * 並行するビルドは同じところで止まるので、1つの段では「前の実行でも積んだ報告を全ビルド分積む → 全ビルドの答えを引く → 答えを受けた報告を積む」の
 * 順にする（ビルドごとに引いて積むと、後のビルドの答えが先のビルドの新しい報告を消し、答えの無いビルドの返し終えた報告がもう一度返る）
 */
function answerTo(key) {
  if (answers[key] !== undefined) for (const report of reports.values()) shown.set(report.id, report.remarks.length)
  return answers[key]
}
const questions = input.docs.stories.endsWith('/user-stories.md') ? input.docs.stories.replace(/[^/]+$/, 'questions.md') : undefined
/** 作業役に渡す、答えの在処 */
const given = (key) => `${input.answersFile} の answers の「${key}」${questions === undefined ? '' : `（Q の問いと答えは ${questions}）`}`
/** 報告に書く答え */
const cited = (key) => `答え ${key}${answers[key].refs === '' ? '' : `（${answers[key].refs}）`}`
/**
 * 危険を残す答えに求める、同意の在処。patch には questions.md が無いので、番号は在処にならず、合意の下書きの「同意する文面」
 * （受け入れは ADR として、P1 で同意を取る）か「受け入れたこと」を指させる
 */
const CONSENT = questions === undefined
  ? { cited: /同意する文面|受け入れたこと/, place: '合意の下書きの「同意する文面」か、constraints・ADR の「受け入れたこと」', record: '同意した文面のとおりに書く' }
  : { cited: /Q\d+|同意する文面|受け入れたこと/, place: 'questions.md の番号', record: 'constraints の「受け入れたこと」に書く' }
const cites = (answer) => CONSENT.cited.test(answer.refs)
const UNCITED = `。答えに、同意の在処（${CONSENT.place}）が無い`
const RISK_LEFT = '直していない危険'
const AGENT = (name) => `${input.agentPrefix ?? 'hikyaku:'}${name}`

const text = { type: 'string' }
const list = (items) => ({ type: 'array', items })
const object = (properties, optional = []) => ({
  type: 'object', properties, additionalProperties: false, required: Object.keys(properties).filter((key) => !optional.includes(key)),
})
const SAME_RISK = '同じ危険とは、欠けている守り（ログインが無いなど）と、届く人・経路が同じもの。その口でできる操作が増えた、誰がしたかが残らない、のような帰結と言い換えは同じ。届く人か経路が増える、個人情報が新しく残る・出る・消せない、データが戻せなくなるのは別の危険'
const DECISION = object({
  finding: { ...text, description: '渡された指摘についての判断なら、その番号（F1）。違えば空' },
  what: { ...text, description: 'ユーザーが決めること（要件の未達・設計と違える必要・範囲の変更・行き詰まり）。2文まで' },
  tried: { ...text, description: '試したこと。1文' },
  options: { ...text, description: '選択肢と、それぞれで失うもの。400 字まで' },
  recommendation: { ...text, description: '推奨と理由。2文まで' },
}, ['finding'])
const WORK = object({
  files: { ...list(text), description: '変えた・足した・消したファイル（リポジトリルートから）' },
  decisions: { ...list(DECISION), description: 'ユーザーの判断が無いと進められないこと。無ければ空' },
  unfixed: { ...list(text), description: '渡された指摘のうち、コードで直さなかったものの番号（F1 など）。注意書きを足しただけのものも入れる。指摘を渡されていなければ空' },
  later: { ...list(object({ finding: text, build: text })), description: '渡された指摘のうち、後の段のビルドが作る・書くもので直るものの番号と、そのビルド（B4）。無ければ空' },
}, ['later'])
const CHECK = object({
  commit: { ...text, description: '出力の JSON の commit' },
  passed: { type: 'boolean', description: '出力の JSON の passed。コマンドそのものが動かなかったら false' },
  failure: { ...text, description: '出力の JSON の failure をそのまま（4000 字まで）。コマンドそのものが動かなかったら、その出力の末尾 40 行' },
  securityRequired: { type: 'boolean', description: '出力の JSON の securityRequired。コマンドそのものが動かなかったら true' },
  securityEvidence: { ...text, description: '出力の JSON の securityEvidence をそのまま' },
})
const level = { type: 'string', enum: ['高', '中', '低'] }
const REVIEW = object({
  findings: list(object({ severity: level, confidence: level, where: { ...text, description: 'ファイル:行' }, what: { ...text, description: 'どの入力・状態で何が起きるか。2文まで' }, evidence: { ...text, description: '辿ったコードか、動かした結果。800 字まで' }, fix: { ...text, description: '直し方の方向。2文まで' }, userRisk: { type: 'boolean', description: '直さずに出すと、外の人か権限の無い人がデータや操作に届く経路、情報の漏れ、戻せない損失が残るか。重要度と、設計や README に「残る危険」と書いてあるかには関わらず判定する' }, consent: { ...text, description: `userRisk が true で、ユーザーが同じ危険に同意した記録があるときだけ、その在処（questions.md の「回答」のある答えの番号 Q6、合意の下書きの「同意する文面」、constraints の「受け入れたこと」のどれか）。AI が設計や README に書いた「残る危険」と、questions.md の「AI の答え」は同意ではない。無ければ空。${SAME_RISK}` } })),
  unmet: { ...list(text), description: '満たしていない・確かめられない基準の番号と理由（1件1文）。2回目と専任のレビューでは空' },
})

const builds = new Map(input.builds.map((build) => [build.id, build]))
const reports = new Map(input.builds.map((build) => [build.id, { id: build.id, status: '未着手', files: [], remarks: [] }]))
const stops = []
/** ビルドごとに、前の実行でメインに返し終えた remarks の件数 */
const shown = new Map()
let agents = 0
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`
/**
 * 所要の印。実行の記録を読めない環境でだけ入力に marks があり、エージェントに開始と終了を記録させる（build timing が読む）。
 * 記録を読める環境では足さない（指示とコマンドが1つずつ増えるため）
 */
const marked = (label) => (input.marks === undefined ? '' : `\n\n所要の記録: 最初に「${input.marks} ${quote(label)} --edge start」、結果を返す直前に「${input.marks} ${quote(label)} --edge end」を実行する（時刻を記録するだけ。出力は読まなくてよい）`)
const run = (prompt, options) => { agents += 1; return agent(`${prompt}${marked(options.label)}`, options) }
const each = (items, start) => parallel(items.map((item) => () => start(item)))
/** 読むだけのエージェントは、終わらなければその場で1回だけやり直す（書き込む build-worker は、途中の作業ツリーに同じ指示を重ねないよう対象にしない） */
const read = async (prompt, options) => (await run(prompt, options)) ?? run(prompt, { ...options, label: `${options.label}:やり直し` })
const lines = (items) => items.map((item) => `- ${item}`).join('\n')
const isCommit = (value) => typeof value === 'string' && /^[0-9a-f]{7,64}$/.test(value)
const plain = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/**
 * 指摘の場所（「ファイル:行」。レビューは絶対パスで書くこともあり、複数のファイルを並べることもある）が指している、そのビルドの
 * 変えたファイルのうち、いちばん長いパスの長さ。指していなければ 0。先頭の一致（startsWith）で見ると、絶対パスの指摘がどのビルドにも
 * 当たらず、段の先頭のビルドに渡って、範囲の外なので直せないまま止まる
 */
const pointed = (where, files) => Math.max(0, ...files.filter((file) => new RegExp(`(?<![\\w.-])${plain(file)}(?![\\w.-])`).test(where)).map((file) => file.length))

/** 次の指示とメインに載る文字列の上限。欄の description にも書く。切ったら log に出す */
const LIMITS = { short: 300, text: 800, output: 4000 }
function cut(value, limit, where, keep = 'head') {
  if (value.length <= limit) return value
  log(`長いので切りました: ${where}（${value.length} 字 → ${limit} 字）`)
  return keep === 'tail' ? `（前略）${value.slice(-limit)}` : `${value.slice(0, limit)}（後略）`
}
/** 指摘の番号。直さなかった指摘を、build-worker が記録で指すため */
let findings = 0
const number = (finding) => { findings += 1; return { ...finding, id: `F${findings}` } }
/** 残すかをユーザーに尋ねる指摘。同意の在処は、ユーザーの答えが残る3か所だけを認める（設計や README の記述では外さない）。scripts/lib/build-run.mts の CONSENT_PLACES と同じ式 */
const consentedAt = (finding) => (finding.accepted !== undefined ? `答え ${finding.accepted}`
  : /Q\d+|同意する文面|受け入れたこと/.test(finding.consent) && finding.consent.match(/Q\d+|同意する文面|受け入れたこと/g).some((place) => !AI_ANSWERED.has(place)) ? finding.consent : '')
const needsUser = (finding) => finding.userRisk && consentedAt(finding) === ''
const describe = (finding) => `${finding.id} ${needsUser(finding) ? '（残すならユーザーの同意が要る）' : finding.userRisk ? `（同意済み: ${cut(consentedAt(finding), LIMITS.short, '同意の在処')}。直さないなら unfixed に入れ、判断は求めない）` : ''}${detail(finding)}`
const consentedNote = (finding) => `同意済みとして残した危険: ${finding.where} ${finding.what}（同意: ${cut(consentedAt(finding), LIMITS.short, '同意の在処')}）。同じ危険への同意かを確かめ、違えばユーザーに尋ねる`
const detail = (finding) => `[重要度 ${finding.severity}・確信度 ${finding.confidence}] ${finding.where} ${finding.what}（根拠: ${finding.evidence} / 直し方: ${finding.fix}）`

/** 後の段のビルド。そこで作る・書くもので直る指摘は、止まらずにその段へ回す */
const laterThan = (id) => input.waves.slice(input.waves.findIndex((ids) => ids.includes(id)) + 1).flat()
/** 前の段から回ってきた指摘（ビルドごと） */
const carried = new Map(input.builds.map((build) => [build.id, []]))
/**
 * ユーザーが受け入れた危険に、その答えのキーを同意の在処として付ける（あとの直しと2回目のレビューで、同じ危険をもう一度尋ねない）。
 * 指示に出るのはキーだけにする（答えの番号は、questions.md の書き直しで再開のたびに変わりうる。指示が変わると、終わったエージェントまでやり直しになる）。
 * 指摘は、回すときにビルドごとに写してあるので、ほかのビルドの指示は変わらない
 */
const accepted = (findings, key) => { for (const finding of findings) finding.accepted = key }
/**
 * 同意があって、直さずに残した危険の印（finding.left）。2回目のレビューを起動する理由にしない（直しの差分に見るものが無く、同じ指摘が
 * 「高が残った」と返って、同意済みのことでもう一度止まる）。コードで直したものには付けない（直しは、2回目が見る）
 */
const leave = (findings) => { for (const finding of findings) finding.left = true }
const handed = (id) => (carried.get(id).length === 0 ? '' : `\n前の段から回ってきた指摘（この段で直す。直さなかったものは unfixed に番号を入れる）:\n${lines(carried.get(id).map(describe))}`)

/**
 * 担当の基準。骨組みとレイヤーごとのビルドは基準を持たず、設計の「インターフェース」の節と突き合わせる
 * （基準は、結合のビルドか最上位のレイヤーのビルドが確かめる）
 */
const criteriaOf = (build) => (build.criteria.length === 0
  ? '受け入れ基準: 担当なし。設計の「インターフェース」の節と突き合わせる（節にある型・関数の形・スキーマ・生成物を、そのとおりに作る・守る。受け入れ基準は、結合のビルドか最上位のレイヤーのビルドが確かめる）'
  : `受け入れ基準: ${input.docs.stories}（担当: ${build.criteria.join(', ')}）`)
/** 設計が、ビルドの中では確かめられないと挙げた基準（外部のサービスの実際の出力でしか確かめられないものなど）のうち、このビルドの担当 */
const unverifiable = (build) => build.criteria.filter((criterion) => (input.unverifiable ?? []).includes(criterion))
/**
 * 作業役が実行するテスト。ビルドが複数あるときは範囲のテストだけにし、全体のテストは段の終わりに検証役が流す
 * （何体もが別々に全体を流すと時間がかかり、並行する担当の書きかけも拾う）。ビルドが1つなら、範囲が全体なのでそのまま渡す
 */
const testsOf = (build) => {
  const whole = '全体のテスト・型検査・lint は、段の終わりに検証役が流すので実行しない'
  if (build.tests !== undefined) return `${build.tests}（自分の範囲のテスト。${whole}）`
  if (input.builds.length === 1) return input.tests
  return `自分が足した・変えたテストと、範囲のパスのテストだけを実行する（全体のコマンドは「${input.tests}」。この中から範囲に絞る。${whole}）`
}

/** そのビルドの前提。同じビルドのエージェントには同じ文面を渡す */
const brief = (build) => [
  `目的: ${build.goal}`,
  criteriaOf(build),
  ...(unverifiable(build).length === 0 ? [] : [`ビルドの中では確かめられない基準（設計の同名の節に、いつ・誰が確かめるかがある。テストで確かめられる部分だけを作り、確かめられない部分にテストが無くても、未達・不足としない。処理そのものが無い・誤っているときは、findings に挙げる）: ${unverifiable(build).join(', ')}`]),
  ...(input.docs.design.length === 0 ? [] : [`設計: ${input.docs.design.join('、')}`]),
  ...(input.docs.rules.length === 0 ? [] : [`規約と制約: ${input.docs.rules.join('、')}`]),
  `範囲: ${build.scope.length === 0 ? '受け入れ基準と設計が触れるファイル' : build.scope.join(', ')}`,
  ...(input.places === undefined ? [] : [`調べてある場所（ここから読む）: ${input.places}`]),
  `確かめ方: ${testsOf(build)}`,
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

/** 同じ段に、並行して書いている担当がいない */
const alone = (id) => input.waves.some((ids) => ids.length === 1 && ids[0] === id)

/** 書く側にだけ渡す。基準ごとの確認は、返り値に入れずに記録させ、PR の表は pr body が作る（メインの文脈を通さないため） */
const task = (id) => `${brief(builds.get(id))}\n基準ごとの確認の記録: ${input.commands.criteria} --build ${id} --record （標準入力に1件1行。${builds.get(id).criteria.length === 0 ? '担当の基準は無いので、基準の行は書かない。' : '担当の基準ごとに「<基準の番号>: \`tests/…\` の「テスト名」」。確かめていなければ「<基準の番号>: 未確認: 理由」。直しでテストを変えたら、その基準を書き直す。'}設計や基準と違えた点・解釈で決めた点は「違えた点: …」、無ければ「違えた点: なし」。渡された指摘のうち直さなかったものは「直さなかった指摘: [重要度] ファイル:行 要点 — 理由」）${alone(id) ? '\n範囲の外でも、全体のテストを通すのに要る数行（操作の一覧の表に足した行など）は書いてよい。違えた点に書く' : ''}${handed(id)}`

function merge(id, received) {
  const at = (field) => `${id} の ${field}`
  const work = {
    ...received,
    decisions: received.decisions.map((item) => Object.fromEntries(Object.entries(item).map(([field, value]) => [field, cut(value, LIMITS.text, at('decisions'))]))),
  }
  const report = reports.get(id)
  report.files = [...new Set([...report.files, ...work.files])]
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
  const unfixed = new Map()
  for (let round = 1; pending.length > 0; round += 1) {
    const next = []
    const asked = []
    for (const { id, work: received } of pending) {
      if (received === null) { stop(id, null, 'エージェントが終わらなかった（答えは要らない。再開するとやり直す）', ''); continue }
      const work = merge(id, received)
      unfixed.set(id, work.unfixed)
      if (work.decisions.length === 0) continue
      const key = `${id}:実装:${round}`
      asked.push({ id, work, key, answer: answerTo(key) })
    }
    for (const { id, work, key, answer } of asked) {
      // 前の段から回ってきた危険への判断なら、危険の本文も見せる（回したときは log にしか出ていない）。受け入れたら、直しのあとに同じ指摘で止まらない
      const risks = carried.get(id).filter((finding) => needsUser(finding) && work.decisions.some((decision) => decision.finding === finding.id))
      const unsupported = answer?.action === 'accept' && risks.length > 0 && !cites(answer)
      if (answer === undefined || unsupported) {
        stop(id, key, risks.length === 0 ? 'ユーザーの判断が要る' : `ユーザーの判断が要る。前の段から回ってきた、${RISK_LEFT}への判断を含む。直すか、受け入れて制約に書くかを、ユーザーが決める（設計や README の記述は同意ではない）${unsupported ? UNCITED : ''}`,
          [...work.decisions, ...risks.map(describe)])
      } else if (answer.action === 'accept') {
        reports.get(id).remarks.push(`ユーザーが受け入れた: ${cited(key)}`)
        accepted(risks, key)
      } else next.push({ id, work, key })
    }
    const again = await each(next, ({ id, work, key }) => run(
      `${task(id)}\n\n前の担当が作業ツリーに途中まで作り、次の判断をユーザーに求めた。答えに沿って続きを終える。\n判断: ${JSON.stringify(work.decisions)}\nユーザーの答え: ${given(key)}`,
      { label: `実装の続き ${id}`, phase: '実装', agentType: AGENT('build-worker'), effort: 'medium', schema: WORK },
    ))
    pending = next.map(({ id }, index) => ({ id, work: again[index] }))
  }
  return unfixed
}

/** 検証。スクリプトはコマンドを実行できないので、作った本人ではないエージェント1体に、決まったコマンドの結果だけを返させる */
async function check(ids, since, name) {
  phase('検証')
  // 前の段の直しも、ここでコミットに入れる
  const files = [...new Set([...reports.values()].flatMap((report) => report.files))]
  // コミット・全体のテスト・基準の記録の検査・セキュリティの判定を、1つのコマンドが順に行って JSON で返す（検証役の往復を1回にする）。
  // コミットするファイルは標準入力で渡す（パスを渡さなければ、何もステージしない）
  const checked = await read(
    [
      '次のコマンドを1回だけ実行し、出力の JSON の値をそのまま返す。全体のテストを流すので、打ち切りの時間は最大にする。',
      `printf '%s\\n' ${files.map(quote).join(' ')} | ${input.commands.check} --build ${ids.join(',')} --since ${since} --message ${quote(`${name}（${ids.join(', ')}）`)} --tests ${quote(input.tests)}`,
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
    `${task(id)}\n\n実装は作業ツリーにある。次の指摘の箇所を直し、テストを通し直す。読むのは指摘の場所と、それを確かめるテストだけでよい。確信度が低いものは、起きるかを確かめてから直す。重要度が低のものは、範囲の中で数行で直せるものだけ直す。「残すならユーザーの同意が要る」とあるものは、合意した契約の中で直せるなら直す。直すと契約や設計が変わるものは、注意書きで済ませずに unfixed に入れる（依頼した側がユーザーに尋ねる）。設計に「残る危険」と書いてあっても、それは同意ではない。直さないもの（誤りだと思う・大きい・範囲の外）は、理由を「直さなかった指摘」として記録する。確かめるのに数分を超える計測（ベンチマークの流し直し・新旧の比較）が要るものは、測らずに unfixed に入れ、要る計測を理由に書く（測るかは依頼した側が決める）。${laterThan(id).length === 0 ? '' : `後の段が作る・書くもので直るものは、判断を求めずに later に入れる（その段が直し、直らなければそこで止まる）。「残すならユーザーの同意が要る」ものを回せるのは、後の段がコードで危険そのものを無くすときだけ（README や注意書きを書くだけなら unfixed。回しても、後の段で同じことを尋ねて止まる）。後の段: ${laterThan(id).map((later) => `${later} ${builds.get(later).goal}`).join(' / ')}。`}\n${lines(items)}`,
    { label: `直し ${id}`, phase: '直し', agentType: AGENT('build-worker'), effort: 'medium', schema: WORK },
  ))
  return works.map((work, index) => {
    if (work === null) { stop(targets[index].id, null, '直しのエージェントが終わらなかった（再開するとやり直す）', ''); return null }
    return merge(targets[index].id, work)
  })
}

/** 直しで残ったもの。後の段で直るものはその段へ回し、同意済みの危険は報告に並べ、尋ねるものだけを返す */
function remaining(id, findings, work) {
  const moved = new Set()
  for (const { finding: number, build } of work.later ?? []) {
    const finding = findings.find((item) => item.id === number)
    if (finding === undefined || !laterThan(id).includes(build)) continue
    moved.add(number)
    carried.get(build).push({ ...finding })
    log(`${number} は ${build} で直します`)
  }
  const refers = (finding) => work.unfixed.includes(finding.id) || work.decisions.some((decision) => decision.finding === finding.id) || (work.later ?? []).some((item) => item.finding === finding.id)
  const left = findings.filter((finding) => finding.userRisk && !moved.has(finding.id) && refers(finding))
  const consented = left.filter((finding) => !needsUser(finding))
  leave(consented)
  for (const finding of consented) reports.get(id).remarks.push(consentedNote(finding))
  const settled = new Set([...moved, ...consented.map((finding) => finding.id)])
  return { decisions: work.decisions.filter((decision) => !settled.has(decision.finding)), risks: left.filter(needsUser) }
}

/** 検証で落ちたところの直しと、答えを受けた直しで残った判断。もう一度は止まらず、PR に並べる */
const leftover = (ids, works) => works.forEach((work, index) => {
  for (const decision of work?.decisions ?? []) reports.get(ids[index]).remarks.push(`直しのあとも判断が残っている: ${decision.what}`)
})

/**
 * 検証で落ちたところの担当。失敗の出力に、そのビルドが変えたファイル・ビルドの番号・担当の基準が出ているビルドに絞る
 * （段の全ビルドに1体ずつ起動すると、関係の無いビルドの担当まで読み直す）。出力からは決められなければ、段の全ビルド
 */
function ownersOf(ids, failure) {
  if (ids.length === 1) return ids
  const named = ids.filter((id) => reports.get(id).files.some((file) => failure.includes(file))
    || new RegExp(`(?<![A-Za-z0-9])${id}(?![0-9])`).test(failure)
    || builds.get(id).criteria.some((criterion) => new RegExp(`${plain(criterion)}(?![0-9])`).test(failure)))
  if (named.length === 0 || named.length === ids.length) return ids
  log(`検証で落ちたところの直しを、出力に出ている ${named.join(', ')} に絞ります`)
  return named
}

/**
 * 失敗の出力に出ている、この段のどの担当の範囲にも無いパス（ほかの段のビルドの「触る」にあるもの）。
 * 応答に項目を足したビルドと、その応答を見る既存のテストを直すビルドが別の段にあると、この段の誰も直せずに止まる。
 * 検証で落ちたところの直しは、並行して書く担当がいないので、1体にだけ範囲の外のそのファイルを直させる
 */
function beyond(ids, failure) {
  if (ids.length === 1) return []
  const head = (path) => path.split('*')[0]
  // glob は、その頭のディレクトリで始まる、出力に出ている実際のパスで見る（後の段が親の glob を持つと、この段の範囲のファイルまで外と読むため）
  const named = (entry) => (!entry.includes('*') ? (failure.includes(entry) ? [entry] : [])
    : head(entry).endsWith('/') ? failure.match(new RegExp(`${plain(head(entry))}[^\\s:'"\`()<>,]+`, 'g')) ?? [] : [])
  const covers = (entry, path) => entry === path || (entry.includes('*') && head(entry) !== '' && path.startsWith(head(entry)))
  const own = ids.flatMap((id) => builds.get(id).scope)
  return [...new Set(input.builds.filter((build) => !ids.includes(build.id)).flatMap((build) => build.scope).flatMap(named))]
    .filter((path) => !own.some((entry) => covers(entry, path)))
}

/** コミットして検証を通す。落ちたら1回だけ直し、それでも落ちればユーザーに上げる。直しを、検証を通さずに終えないために、書いたあとは必ずここを通る */
async function verified(ids, since, name, key) {
  let checked = await check(ids, since, name)
  for (let round = 0; checked !== null && !checked.passed; round += 1) {
    const failure = `全体の検証が落ちた: ${checked.failure}`
    const outside = beyond(ids, checked.failure)
    const owners = outside.length === 0 ? ownersOf(ids, checked.failure) : [ownersOf(ids, checked.failure)[0]]
    if (outside.length > 0) log(`落ちたところが、この段の担当の範囲に無いので（${outside.join(', ')}）、${owners[0]} の1体に直させます`)
    const how = outside.length === 0
      ? '自分の担当に関わるところだけ直す'
      : `落ちたところに、この段のどの担当の範囲にも無い ${outside.join(', ')} がある。いまは並行して書く担当がいないので、この段の変更（どのビルドのものでも）が設計と契約のとおりなら、範囲の外のこのファイルの期待値を、その変更に合わせて直してよい（違えた点に書く）。設計と契約に無い変化が原因なら、テストは変えずに decisions に入れる`
    if (round === 0) leftover(owners, await fix(owners.map((id) => ({ id, items: [`${failure}（${how}）`] }))))
    else {
      const answerKey = `${ids.join('+')}:${key}:${round}`
      const answer = answerTo(answerKey)
      if (answer === undefined) { for (const id of ids) stop(id, answerKey, '直しても検証が通らない', checked.failure); return null }
      if (answer.action === 'accept') { for (const id of ids) reports.get(id).remarks.push(`検証が通らないまま、ユーザーが受け入れた: ${cited(answerKey)}`); return checked }
      leftover([owners[0]], await fix([{ id: owners[0], items: [failure, `ユーザーの答え: ${given(answerKey)}`] }]))
    }
    if (stops.length > 0) return null
    checked = await check(ids, since, '検証で落ちたところの直し')
  }
  if (checked === null) for (const id of ids) stop(id, null, '検証のエージェントが終わらなかった（再開するとやり直す）', '')
  return checked
}

/** 1つの段（触るファイルが重ならず、依存も片づいたビルド）を終わりまで進める。次の段の基準のコミットを返す */
async function wave(ids, since) {
  const unhandled = await implement(ids)
  if (stops.length > 0) return since

  const built = await verified(ids, since, `${input.unit} のビルド`, '検証')
  if (built === null) return since
  const { commit } = built

  phase('レビュー')
  const secure = input.security === true || built.securityRequired
  const view = (id) => [
    `差分: git diff -W ${since} -- <コード>（変わった関数の全体が出るので、ファイルの全文は読まなくてよい。文書は -W 無し。未追跡のファイルを含む。対象は ${ids.length === 1 ? 'すべて' : `ビルド ${id} の変更: ${reports.get(id).files.join(', ')}`}）`,
    `差分の事実: ${input.commands.facts} --since ${since}`,
    ...(questions === undefined ? [] : [`ユーザーの答え: ${questions}`]),
    ...(carried.get(id).length === 0 ? [] : [`前の段から回した指摘（直ったかも見る）:\n${lines(carried.get(id).map(describe))}`]),
  ]
  const jobs = [
    ...ids.map((id) => ({ id, kind: 'change' })),
    ...(secure ? [{ id: ids[0], kind: 'security' }] : []),
  ]
  const reviews = await each(jobs, ({ id, kind }) => kind === 'security'
    ? review(
      [`差分: git diff -W ${since} -- <コード>（変わった関数の全体が出る。未追跡のファイルを含む）`, `当たった区分と場所: ${built.securityEvidence || '設計から、危険があると分かっている'}`, `合意と、ユーザーの同意の記録: ${[input.docs.stories, ...(questions === undefined ? [] : [questions]), ...input.docs.rules].join('、')}`, ...(input.docs.design.length === 0 ? [] : [`設計: ${input.docs.design.join('、')}`])].join('\n'),
      { label: `セキュリティ ${ids.join(', ')}`, agentType: AGENT('security-reviewer') },
    )
    : review(
      [brief(builds.get(id)), ...assigned(id), '', ...view(id), `作った側の申告（基準ごとの確認・違えた点・直さなかった指摘）: ${input.commands.criteria} --build ${id}`, `セキュリティ: ${secure ? '専任が見る' : '含める'}`].join('\n'),
      { label: `レビュー ${id}`, agentType: AGENT('change-reviewer') },
    ))

  const found = new Map(ids.map((id) => [id, carried.get(id).filter((finding) => unhandled.get(id)?.includes(finding.id))]))
  jobs.forEach(({ id, kind }, index) => {
    const review = reviews[index]
    if (review === null) { stop(id, null, 'レビューのエージェントが終わらなかった（再開するとやり直す）', ''); return }
    for (const finding of review.findings) {
      // 専任の指摘は、そのファイルを変えたビルドに返す（どのビルドの変えたファイルも指していなければ、段の先頭）
      const hits = ids.map((candidate) => pointed(finding.where, reports.get(candidate).files))
      const owner = kind === 'change' || Math.max(...hits) === 0 ? id : ids[hits.indexOf(Math.max(...hits))]
      found.get(owner).push(number(finding))
    }
    const others = elsewhere(id).filter((build) => build.when !== '前の段で作った').flatMap((build) => build.criteria)
    const outside = [...others, ...(input.unverifiable ?? [])]
    for (const unmet of review.unmet) {
      const ids = unmet.match(/(?:US|P)-\d+\.\d+/g) ?? []
      if (ids.length > 0 && ids.every((criterion) => outside.includes(criterion))) {
        log(`担当の外か、ビルドの中では確かめられない基準なので、${id} の未達に数えません: ${ids.join(', ')}`)
        // 確かめられない基準への指摘は、止めないが捨てない（処理そのものが無いという指摘かもしれない。メインが「確かめる」で読む）
        if (ids.some((criterion) => (input.unverifiable ?? []).includes(criterion))) reports.get(id).remarks.push(`ビルドの中では確かめられない基準への、レビューの未達の指摘（止めていない）: ${unmet}`)
        continue
      }
      found.get(id).push(number({ severity: '高', confidence: '高', where: '受け入れ基準', what: unmet, evidence: 'レビュー', fix: '基準を満たす', userRisk: false, consent: '' }))
    }
  })
  if (stops.length > 0) return since

  // 低も、文脈を持つ build-worker に渡す（メインが直すと、コードを読む量が増え、直しが誰の目も通らない）
  const bySeverity = (id) => ['高', '中', '低'].flatMap((severity) => found.get(id).filter((finding) => finding.severity === severity))
  const targets = ids
    .map((id) => ({ id, highs: found.get(id).filter((finding) => finding.severity === '高'), items: bySeverity(id).map(describe) }))
    .filter((target) => target.items.length > 0)
  if (targets.length === 0) return finish(ids, commit)

  const works = await fix(targets)
  if (stops.length > 0) return since
  // 直しで残った判断と、害が成果物に残る危険を、1回の停止にまとめる（別々に止めると、同じ指摘に2回答えることになる）。
  // 危険を残すかは、重要度によらずユーザーが決める。同意の在処の無い答えでは、残したまま先へ進めない（サイクルでも patch でも）
  let open = targets.map(({ id }, index) => ({ id, ...remaining(id, found.get(id), works[index]) }))
  for (let round = 1; ; round += 1) {
    const next = []
    // 答えたあとに残った判断は、もう一度は止まらず PR に並べる。危険だけは、同意か直しがあるまで止まる
    if (round > 1) for (const { id, decisions } of open) for (const decision of decisions) reports.get(id).remarks.push(`直しのあとも判断が残っている: ${decision.what}`)
    const asked = open
      .filter(({ decisions, risks }) => risks.length > 0 || (round === 1 && decisions.length > 0))
      .map((entry) => ({ ...entry, key: `${entry.id}:直し${round === 1 ? '' : `:${round}`}` }))
      .map((entry) => ({ ...entry, answer: answerTo(entry.key) }))
    for (const { id, decisions, risks, key, answer } of asked) {
      const unsupported = answer?.action === 'accept' && risks.length > 0 && !cites(answer)
      if (answer === undefined || unsupported) {
        const judged = new Set(decisions.map((decision) => decision.finding))
        stop(id, key, `${risks.length === 0 ? 'ユーザーの判断が要る' : `${RISK_LEFT}がある。直すか、受け入れて制約に書くかを、ユーザーが決める（設計や README の記述は同意ではない）`}${unsupported ? UNCITED : ''}`, [
          ...(round === 1 ? decisions : []),
          ...risks.map((finding) => (judged.has(finding.id) && round === 1 ? `${finding.id}（残すならユーザーの同意が要る。上の判断のとおり）` : describe(finding))),
        ])
      } else if (answer.action === 'accept') {
        reports.get(id).remarks.push(risks.length === 0 ? `ユーザーの答え: ${cited(key)}` : `残る危険 ${risks.map((finding) => finding.id).join('、')} は、${cited(key)}でユーザーが受け入れた。${CONSENT.record}`)
        accepted(risks, key)
        leave(risks)
      } else next.push({ id, key, risks })
    }
    if (stops.length > 0) return since
    if (next.length === 0) break
    const again = await fix(next.map(({ id, key, risks }) => ({ id, items: [...risks.map(describe), `ユーザーの答えに沿って直す（答えにある契約や設計の変更はしてよい）: ${given(key)}`] })))
    if (stops.length > 0) return since
    open = next.map(({ id, key, risks }, index) => {
      const left = remaining(id, found.get(id).filter((finding) => !finding.userRisk || risks.includes(finding)), again[index])
      if (left.risks.length === 0 || !cites(answers[key])) return { id, ...left }
      reports.get(id).remarks.push(`残る危険 ${left.risks.map((finding) => finding.id).join('、')} は、${cited(key)}に沿って扱った。残したものは、${CONSENT.record}`)
      return { id, decisions: left.decisions, risks: [] }
    })
  }

  const fixed = await verified(targets.map(({ id }) => id), commit, 'レビューの指摘の直し', '直しの検証')
  if (fixed === null) return since
  if (fixed.securityRequired && !secure) for (const { id } of targets) reports.get(id).remarks.push('直しの差分がセキュリティの区分に当たった（専任のレビューは見ていない）')

  // 同意があって直さずに残した危険だけが高なら、2回目に見せるものが無い
  const again = targets.map(({ id, highs }) => ({ id, high: highs.filter((finding) => !finding.left).map(describe), left: found.get(id).filter((finding) => finding.left).map(describe) })).filter((target) => target.high.length > 0)
  if (again.length === 0) return finish(ids, fixed.commit)
  phase('2回目のレビュー')
  const seconds = await each(again, ({ id, high, left }) => review(
    [
      '2回目。直しの差分だけを対象にする。',
      ...assigned(id),
      ...(left.length === 0 ? [] : [`同意があって、直さずに残した危険（直しの対象ではない。直しの差分が広げていなければ、findings に挙げ直さない）:\n${lines(left)}`]),
      `直しの差分: git diff -W ${commit} -- ${reports.get(id).files.map(quote).join(' ')}（未追跡のファイルを含む）`,
      `前回の高の指摘:\n${lines(high)}`,
      `直さなかった指摘と理由: ${input.commands.criteria} --build ${id} --notes`,
    ].join('\n'),
    { label: `2回目 ${id}`, phase: '2回目のレビュー', agentType: AGENT('change-reviewer') },
  ))
  const remained = []
  again.forEach(({ id }, index) => {
    if (seconds[index] === null) { stop(id, null, '2回目のレビューのエージェントが終わらなかった（再開するとやり直す）', ''); return }
    // 危険を残すかは、1回目と同じく重要度によらずユーザーが決める。高の指摘と一緒に、:レビュー の1回で尋ねる（キーを分けると2回止まる）
    // 同意の在処のある危険は、高でも止めずに報告に並べる（1回目も、在処があれば止めない）
    const held = seconds[index].findings.filter((finding) => needsUser(finding) || (finding.severity === '高' && !finding.userRisk))
    reports.get(id).remarks.push(...seconds[index].findings.filter((finding) => !held.includes(finding)).map((finding) => (finding.userRisk ? consentedNote(finding) : detail(finding))))
    if (held.length > 0) remained.push({ id, held, risks: held.filter(needsUser), key: `${id}:レビュー` })
  })
  for (const { id, held, risks, key, answer } of remained.map((entry) => ({ ...entry, answer: answerTo(entry.key) }))) {
    const unsupported = answer?.action === 'accept' && risks.length > 0 && !cites(answer)
    if (answer === undefined || unsupported) {
      stop(id, key, risks.length === 0 ? '2回目のレビューでも重要度が高の指摘が残った' : `2回目のレビューで、${RISK_LEFT}が残った。直すか、受け入れて制約に書くかを、ユーザーが決める（設計や README の記述は同意ではない）${unsupported ? UNCITED : ''}`,
        held.map((finding) => `${needsUser(finding) ? '（残すならユーザーの同意が要る）' : ''}${detail(finding)}`))
    } else if (risks.length === 0) reports.get(id).remarks.push(`2回目のレビューで残った高の指摘（${held.length} 件）は、答え ${key} に沿って扱った`)
    else if (answer.action === 'accept') reports.get(id).remarks.push(`2回目のレビューで残った指摘（${held.length} 件。うち、残すと害が残る危険 ${risks.length} 件）は、${cited(key)}でユーザーが受け入れた。${CONSENT.record}`)
    else reports.get(id).remarks.push(`2回目のレビューで残った指摘（${held.length} 件。うち、残すと害が残る危険 ${risks.length} 件）は、${cited(key)}に沿って直した。3回目のレビューは行わないので、危険が直ったかは「確かめる」で見る`)
  }
  if (stops.length > 0) return since
  // 答えが「直す」なら、答えに沿って1回直す。3回目のレビューは行わず、検証で確かめる
  const last = again.filter(({ id }) => answers[`${id}:レビュー`]?.action === 'fix').map(({ id }) => id)
  if (last.length === 0) return finish(ids, fixed.commit)
  leftover(last, await fix(last.map((id) => ({ id, items: [`ユーザーの答えに沿って直す: ${given(`${id}:レビュー`)}`] }))))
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
  if (stops.length === 0) return '手順書の「確かめる」へ進む。差分とコードの全文は読まない（作った本人ではないレビューと検証が済んでいる）'
  const keys = [...new Set(stops.map((entry) => entry.answerKey).filter((key) => key !== null))]
  const risky = stops.some((entry) => entry.reason.includes(RISK_LEFT))
  const asks = keys.length === 0 ? [] : [
    questions === undefined
      ? 'stops の reason と detail を読む。依頼と合意の下書きから答えが決まるものはそれで答え、決まらないものだけを1回にまとめてユーザーに尋ねて記録する'
      : 'stops の reason と detail を読む。チケット・questions.md・設計から答えが決まるものは、questions.md に「**AI の答え**」として根拠と一緒に書いて答える。失うものがある選択（推奨と違う・危険を残す・未達）と、決まらないものは、AI が決めずに1回にまとめてユーザーに尋ね、「**回答**」に書く',
    ...(risky ? [questions === undefined
      ? `「残すならユーザーの同意が要る」危険は、同じ危険への同意の在処（${CONSENT.place}）を答えに書けるときだけ、尋ねずに進める（${SAME_RISK}）。合意に無い危険を受け入れるなら、ユーザーに尋ね、受け入れを下書きの「同意する文面」に足して scope から合意（P1）を取り直し、答えに「同意する文面」と書く`
      : `「残すならユーザーの同意が要る」危険は、同じ危険への同意の番号（Q9 など）を答えに書けるときだけ、尋ねずに進める（${SAME_RISK}）`] : []),
    `hikyaku build input --answer に、答えのキー（${keys.join('、')}）ごとの答えを渡し、出力の answers を args に足す`,
  ]
  const dead = stops.some((entry) => entry.answerKey === null) ? ['終わらなかったエージェントは、再開すればやり直される。同じところで2回続けて止まったら、理由を示してユーザーに尋ねる'] : []
  return [...asks, ...dead, '同じ name に resumeFromRunId を添えて再開する（args のほかの値は変えない）。再開したら「ビルドを続けています」とだけ書いて待つ。途中経過・時間・見込みは書かない'].join('。')
}

/**
 * メインに返す報告。返り値は起動した側の文脈に最後まで残り、約 12KB を超えると通知で切られて読み直しになる。基準ごとの確認・違えた点・
 * 直さなかった指摘は、build-worker が記録しているので入れない（build criteria --notes で、最後に1回読む）。ここに入れるのは、
 * スクリプトしか知らないこと（2回目のレビューで残った指摘など）のうち、まだ返していないものだけ
 */
function remarks() {
  const bytes = (value) => [...JSON.stringify(value)].reduce((sum, letter) => sum + (letter.codePointAt(0) > 0x7f ? 3 : 1), 0)
  const fresh = [...reports.values()].flatMap((report) => report.remarks.slice(shown.get(report.id) ?? 0).map((item) => `${report.id} ${item}`))
  for (const limit of [1200, 400, 200, 80]) {
    const items = fresh.map((item) => (item.length <= limit ? item : `${item.slice(0, limit)}…`))
    if (bytes(items) > 6000 && limit !== 80) continue
    if (items.some((item, index) => item !== fresh[index])) log(`報告の各行を ${limit} 字までに縮めました（全文は実行の記録にある）`)
    return items
  }
}

const status = Object.fromEntries([...reports.values()].map((report) => [report.id, report.status]))
const result = { started: true, finished: stops.length === 0, next: nextStep(), agents, status, stops, remarks: remarks() }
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
  const missing = ['unit', 'tests', 'answersFile'].filter((key) => !filled(value[key]))
  if (!filled(value.commands?.criteria) || !filled(value.commands?.facts) || !filled(value.commands?.check)) missing.push('commands（build input で作り直す。途中のビルドは --continuing）')
  if (!(typeof value.base === 'string' && /^[0-9a-f]{7,64}$/.test(value.base))) missing.push('base（コミット ID）')
  if (!filled(value.docs?.stories) || !Array.isArray(value.docs?.design) || !Array.isArray(value.docs?.rules)) missing.push('docs')
  const planned = Array.isArray(value.builds) ? value.builds : []
  if (planned.length === 0 || planned.some((build) => !filled(build?.id) || !filled(build.goal) || !Array.isArray(build.criteria) || !Array.isArray(build.scope))) missing.push('builds')
  const order = Array.isArray(value.waves) && value.waves.every(Array.isArray) ? value.waves.flat() : []
  if (order.length !== planned.length || planned.some((build) => !order.includes(build?.id))) missing.push('waves')
  return missing.length === 0 ? { input: value } : { reason: `args に足りない・読めない値があります: ${missing.join(', ')}` }
}
