//! 面试题库（QA 库）：把一份面试题文档**确定性**地解析成一问一答的检索块。
//!
//! ## 这是什么 / 为什么
//!
//! RAG 第 1 步。`profile` 走的是「LLM 整理成事实片段」，而面试题库是**结构规整**
//! 的一问一答：`问题行` 后跟若干段 `答案行`。这种文档不需要 LLM——解析是纯规则，
//! 零成本、无编造风险、也不受整理输入的 24000 字上限约束。
//!
//! 本模块只负责**解析 + 切块 + 持久化结构**（[`QaLibrary`] / [`QaChunk`]）。
//! 关键词索引与检索由 `qa-searcher` 基于这些块实现，这里不掺检索逻辑；检索结果
//! 结构 [`QaRetrieval`] 只对齐 `profile::Retrieval` 的两段式形态，供其填充。
//!
//! ## 切块口径（黄金样例 `软件测试面试题_最终版.txt`）
//!
//! - 一问一答 = 一个块，**多段落答案整体保留**，不按段落切（答题口径有依赖）。
//! - 块类型：[`QaChunkType::QaPair`] ×133、[`QaChunkType::Checklist`] ×1（第 12 章
//!   8 项合成 1 块）、[`QaChunkType::Header`] ×1（文档开头 3 行整理原则）。合计 **135**。
//! - 每块正文 63–277 字符（见 [`QaChunk::content_char_len`]，口径=问题字+各答案行字，
//!   不计行分隔符）。
//!
//! ## 解析坑（都已处理）
//!
//! - **BOM**：源文件带 UTF-8 BOM，必须按 utf-8-sig 处理（[`parse_qa_bytes`] 剥字节级
//!   BOM，[`parse_qa_document`] 剥字符串首 `\u{feff}`）。
//! - **第十二章编号重启**：正文编号 1–8 与第一章冲突 → 用复合键 `12-1…12-8`
//!   （见 [`ChecklistItem::key`]），全局问题号仍 1–133。
//! - **孤立「或」**：第 281 行单独一个「或」字是排版残留，作为答案行原样并入答案，
//!   不丢弃、不当成新问题。

use serde::{Deserialize, Serialize};
use std::path::Path;

use crate::error::Result;

/// 一个 QA 块的类型。
///
/// 序列化用 `snake_case`：`qa_pair` / `checklist` / `header`，与检索侧约定一致。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QaChunkType {
    /// 一问一答（第 1–11 章，共 133 块）。检索的主对象。
    QaPair,
    /// 检查清单（第 12 章 8 项合成 1 块）。**常驻**，不检索。
    Checklist,
    /// 头部整理原则（文档开头 3 行合成 1 块）。**常驻**，不检索。
    Header,
}

/// 检查清单里的一个条目（仅 [`QaChunkType::Checklist`] 块使用）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChecklistItem {
    /// 复合键 `12-1` … `12-8`：第十二章正文编号从 1 重启，与第一章冲突，
    /// 故加上章号前缀消歧。
    pub key: String,
    /// 条目正文（已去掉 `N. ` 序号）。
    pub text: String,
}

/// 一个检索块：要么是一问一答，要么是常驻的清单/整理原则。
///
/// **必须 `camelCase`**：结构经 Tauri IPC 与库文件往返，前端读的是 camelCase。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QaChunk {
    /// 文档标识（同一份语料稳定不变，用于索引归属）。
    pub doc_id: String,
    /// 来源文件名（仅用于界面展示「基于哪份文档」）。
    pub source_file: String,
    /// 块类型。
    pub chunk_type: QaChunkType,
    /// 章节名（如「接口测试与网络基础」）。头部块为空串。
    pub chapter_name: String,
    /// 章节序号 1–12。头部块为 0（不在任何章内）。
    pub chapter_index: u8,
    /// 问题号：一问一答为全局 `1`–`133`；清单块为 `12`；头部块为 `0`。
    /// 用字符串是因为第十二章要装复合键 `12-x` 这种形态。
    pub question_no: String,
    /// 题面（已去首尾空白，单行）。清单/头部块为空串。
    pub question_text: String,
    /// 答案正文：各非空段落以 `\n` 连接，**多段落完整保留**。清单块为 8 条
    /// 条目正文换行拼接；头部块为 3 行整理原则换行拼接。
    pub answer_text: String,
    /// 主题标签：确定性派生自章节名（按「与 / 、 / 空白」切分、转小写、去重），
    /// 供检索侧做同主题去重。不依赖 LLM。
    #[serde(default)]
    pub theme_tags: Vec<String>,
    /// 清单条目（仅清单块非空），每项带复合键 `12-x`。
    #[serde(default)]
    pub checklist_items: Vec<ChecklistItem>,
}

impl QaChunk {
    /// 块正文的字符数（预算口径）。
    ///
    /// = 题面字符数 + 各答案行（去首尾空白后）字符数之和。**不计行分隔符**，
    /// 这样与「63–277 字符」的黄金口径一致（分隔换行不算正文）。
    pub fn content_char_len(&self) -> usize {
        let q = self.question_text.trim().chars().count();
        let a: usize = self
            .answer_text
            .lines()
            .map(|line| line.trim().chars().count())
            .sum();
        q + a
    }

    /// 答案段数（非空行数）。多段落答案 >1。
    pub fn answer_paragraphs(&self) -> usize {
        self.answer_text
            .lines()
            .filter(|line| !line.trim().is_empty())
            .count()
    }

    /// 是否**常驻**块（清单 / 头部）：不参与检索，固定注入。
    pub fn is_always_included(&self) -> bool {
        matches!(
            self.chunk_type,
            QaChunkType::Checklist | QaChunkType::Header
        )
    }
}

/// 各类块的计数（便于测试与界面展示）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct QaCounts {
    pub qa_pairs: usize,
    pub checklist: usize,
    pub header: usize,
}

impl QaCounts {
    pub fn total(&self) -> usize {
        self.qa_pairs + self.checklist + self.header
    }
}

/// 解析一致性统计：源文档编号是否连续、空答案比例。
///
/// ## 为什么需要
///
/// 解析器对格式做了若干**硬编码假设**（章节只认中文数字到「十二」、问答块
/// 重新全局编号、第十二章固定当检查清单）。源文档偏离这些假设时，解析不会
/// 报错，而是安静地切出错误的块——用户只看到「导入成功 N 条」，不知道切坏了。
///
/// 这里在解析后做一致性校验，把异常统计暴露给界面（`QaLibraryImport.summary`），
/// 由前端提示用户检查源文档格式。
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QaParseStats {
    /// 源文档问题编号是否连续（问答块从 1 起逐条 +1；第十二章清单从 1 起）。
    pub numbering_continuous: bool,
    /// 编号断点数（0 = 连续）。
    pub numbering_gaps: usize,
    /// 答案正文为空的问答块数（切块正确时不应出现）。
    pub empty_answers: usize,
    /// 空答案占比（0.0–1.0）；没有问答块时为 0。
    pub empty_answer_ratio: f32,
}

impl Default for QaParseStats {
    /// 旧库文件（没有 `parseStats` 字段）反序列化时用：视为「连续、无空答案」，
    /// 不误报。
    fn default() -> Self {
        Self {
            numbering_continuous: true,
            numbering_gaps: 0,
            empty_answers: 0,
            empty_answer_ratio: 0.0,
        }
    }
}

/// 整份题库。**必须 `camelCase`**（同上：IPC / 库文件往返）。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QaLibrary {
    pub doc_id: String,
    pub source_file: String,
    pub chunks: Vec<QaChunk>,
    /// 解析一致性统计（编号连续性 / 空答案比例）。旧库文件没有此字段时取默认
    /// （视为连续、无空答案，不误报）。
    #[serde(default)]
    pub parse_stats: QaParseStats,
}

impl QaLibrary {
    pub fn is_empty(&self) -> bool {
        self.chunks.is_empty()
    }

    /// 仅一问一答块（检索对象）。
    pub fn qa_pairs(&self) -> impl Iterator<Item = &QaChunk> + '_ {
        self.chunks
            .iter()
            .filter(|c| c.chunk_type == QaChunkType::QaPair)
    }

    /// 各类块计数。
    pub fn counts(&self) -> QaCounts {
        let mut counts = QaCounts::default();
        for chunk in &self.chunks {
            match chunk.chunk_type {
                QaChunkType::QaPair => counts.qa_pairs += 1,
                QaChunkType::Checklist => counts.checklist += 1,
                QaChunkType::Header => counts.header += 1,
            }
        }
        counts
    }

    /// 按 `question_no` 找块（调试 / 测试用）。
    pub fn find(&self, question_no: &str) -> Option<&QaChunk> {
        self.chunks.iter().find(|c| c.question_no == question_no)
    }

    /// 常驻段正文（头部整理原则 + 检查清单），供装配时固定注入。
    ///
    /// **有字符预算上限**：文档若没有「一、…」章节行，整个文件会被当作一个
    /// Header 块（见 `parse_qa_document` 的 `header_end`），无预算时每轮提问都
    /// 把整份文档注入 system prompt，token 爆炸。这里按 [`QA_ALWAYS_CHAR_BUDGET`]
    /// 截断：常驻段是「附加参考」，不值得为它挤占简历/项目/命中的预算。
    pub fn always_text(&self) -> String {
        let mut out = String::new();
        let mut used = 0usize;
        for chunk in self.chunks.iter().filter(|c| c.is_always_included()) {
            let cost = if out.is_empty() {
                chunk.answer_text.chars().count()
            } else {
                // 换行符 + 正文
                1 + chunk.answer_text.chars().count()
            };
            if used + cost > QA_ALWAYS_CHAR_BUDGET {
                // 装不下就停：常驻段按原顺序取前若干块，不做半截句子。
                break;
            }
            if !out.is_empty() {
                out.push('\n');
            }
            out.push_str(&chunk.answer_text);
            used += cost;
        }
        out
    }
}

/// 检索结果：对齐 `profile::Retrieval` 的两段式形态（常驻 + 命中）。
///
/// **只定义结构，不实现检索**——检索由 `qa-searcher` 填充本结构，再交给装配处
/// 拼进 system prompt。字段名与 [`crate::profile::Retrieval`] 保持一致，便于统一处理。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QaRetrieval {
    /// 常驻段（头部整理原则 + 检查清单）。没有内容时为空串。
    pub always: String,
    /// 命中段（检索到的问答块，`Q：… A：…` 紧凑行）。
    pub matched: String,
    /// 命中的块下标（对应 [`QaLibrary::chunks`]），便于测试与调试。
    pub matched_indices: Vec<usize>,
}

impl QaRetrieval {
    /// 两段都为空时返回空串，调用方据此完全不追加（与「没有题库」行为一致）。
    pub fn to_prompt(&self) -> String {
        let mut out = String::new();
        if !self.always.is_empty() {
            out.push_str("\n面试常备要点：\n");
            out.push_str(&self.always);
            out.push('\n');
        }
        if !self.matched.is_empty() {
            out.push_str("\n参考问答：\n");
            out.push_str(&self.matched);
            out.push('\n');
        }
        out
    }

    pub fn is_empty(&self) -> bool {
        self.always.is_empty() && self.matched.is_empty()
    }
}

// ---------------------------------------------------------------------------
// 关键词索引与检索
// ---------------------------------------------------------------------------

use std::collections::{HashMap, HashSet};

use crate::profile::{is_structural, tokenize_weighted};

/// 问题字段（题面）的检索权重。题面是检索主键，命中题面比命中答案信号强。
const QUESTION_FIELD_WEIGHT: f32 = 2.5;

/// 答案字段的检索权重（辅助）。
const ANSWER_FIELD_WEIGHT: f32 = 1.0;

/// 最小分阈值：低于该分的块不注入——宁可 0 命中让模型按事实边界自答，
/// 也不注入答非所问的片段（**答非所问比 0 命中更糟**）。
///
/// `pub`：设置项 `Settings::qa_min_score` 的默认值引用它，保证「配置缺省」与
/// 检索内置口径不漂移（改阈值只改这一处）。
pub const MIN_SCORE: f32 = 0.5;

/// 同主题去重：同一 `theme_tags` 主题最多保留的条数（防模板平行题挤占预算）。
const MAX_PER_THEME: usize = 2;

/// 默认 top-k（报告口径 4-5，取 5）。
pub const DEFAULT_QA_TOP_K: usize = 5;

/// 默认 QA 检索段字符预算（报告口径 900-1100，取 1000）。
pub const QA_MATCHED_CHAR_BUDGET: usize = 1_000;

/// 常驻段（头部整理原则 + 检查清单）字符预算。
///
/// 常驻段每轮提问都注入，且对回答的帮助远小于简历/项目/命中问答。文档没有
/// 章节行时整篇会落成一个 Header 块，无上限就会把整份文档灌进每轮提示词。
pub const QA_ALWAYS_CHAR_BUDGET: usize = 1_200;

/// 命中字段：一个词出现在题面还是答案。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Field {
    Question,
    Answer,
}

/// 倒排索引的一条记录：某词出现在哪个块的哪个字段。
#[derive(Debug, Clone, Copy)]
struct Posting {
    /// 块在 [`QaLibrary::chunks`] 中的下标。
    chunk: usize,
    field: Field,
}

/// QA 库的关键词倒排索引 + 检索。
///
/// 由 [`build_keyword_index`] 从 [`QaLibrary`] 构建。只对 [`QaChunkType::QaPair`]
/// 建索引（清单 / 头部是常驻段，不检索）。检索走词法打分（字段加权 + IDF=1/df）
/// + 三重兜底（结构词过滤 / 最小分阈值 / 同主题去重）。
pub struct QaKeywordIndex {
    library: QaLibrary,
    /// 词 → 倒排记录。
    postings: HashMap<String, Vec<Posting>>,
    /// 词 → 文档频率（含该词的块数），用于简化 IDF。
    df: HashMap<String, usize>,
}

/// 从题库构建关键词倒排索引。
///
/// 对每个问答块，分别用 [`tokenize_weighted`] 切分题面与答案，建立倒排。
/// 复合术语、停用/降权在分词层已处理，索引直接沿用。
pub fn build_keyword_index(library: QaLibrary) -> QaKeywordIndex {
    let mut postings: HashMap<String, Vec<Posting>> = HashMap::new();

    for (idx, chunk) in library.chunks.iter().enumerate() {
        if chunk.chunk_type != QaChunkType::QaPair {
            continue;
        }
        for tok in tokenize_weighted(&chunk.question_text) {
            postings.entry(tok.text).or_default().push(Posting {
                chunk: idx,
                field: Field::Question,
            });
        }
        for tok in tokenize_weighted(&chunk.answer_text) {
            postings.entry(tok.text).or_default().push(Posting {
                chunk: idx,
                field: Field::Answer,
            });
        }
    }

    // df = 含该词的**不同块**数（同一词在题面和答案都出现只算一次）。
    let mut df: HashMap<String, usize> = HashMap::new();
    for (word, posts) in &postings {
        let chunks: HashSet<usize> = posts.iter().map(|p| p.chunk).collect();
        df.insert(word.clone(), chunks.len());
    }

    QaKeywordIndex {
        library,
        postings,
        df,
    }
}

impl QaKeywordIndex {
    /// 题库本体（供装配处取常驻段等）。
    pub fn library(&self) -> &QaLibrary {
        &self.library
    }

    /// 被索引的问答块数。
    pub fn indexed_count(&self) -> usize {
        self.library.counts().qa_pairs
    }

    /// 按问题检索，返回两段式 [`QaRetrieval`]。
    ///
    /// 流程：query 加权分词 → 倒排打分（字段加权 × IDF=1/df）→ 三重兜底
    /// （结构词过滤 / 最小分阈值 / 同主题去重）→ 按 top_k 与预算裁剪。
    ///
    /// - `budget`：命中段字符预算，装不下就停（跳过超长块继续试短的）；
    /// - `top_k`：最多注入的块数（报告口径 4-5）；
    /// - `min_score`：最小分阈值，低于该分不注入（见 [`MIN_SCORE`]）。
    ///
    /// 三个参数都会 **clamp 到安全区间**：配置可被手改（budget=0 会静默返回空命中，
    /// top_k=0 同上，min_score 为负等于不设阈值）。前端输入框有同样的区间，
    /// 这里兜底配置文件与旧版本残留。
    pub fn retrieve_with_min_score(
        &self,
        question: &str,
        budget: usize,
        top_k: usize,
        min_score: f32,
    ) -> QaRetrieval {
        let budget = budget.clamp(100, 4_000);
        let top_k = top_k.clamp(1, 10);
        let min_score = if min_score.is_finite() {
            min_score.clamp(0.0, 5.0)
        } else {
            MIN_SCORE
        };
        let mut result = QaRetrieval {
            always: self.library.always_text(),
            ..Default::default()
        };

        let query = tokenize_weighted(question);
        if query.is_empty() {
            return result;
        }

        // —— 打分 ——
        let mut scores: HashMap<usize, f32> = HashMap::new();
        // 是否命中过**内容词**（非结构词）。结构词命中不算内容命中。
        let mut hit_content: HashMap<usize, bool> = HashMap::new();
        for qtok in &query {
            // df=0 的词与任何块都无关，不贡献分数。
            let idf = match self.df.get(&qtok.text) {
                Some(d) if *d > 0 => 1.0 / *d as f32,
                _ => continue,
            };
            if let Some(posts) = self.postings.get(&qtok.text) {
                for p in posts {
                    let field_w = match p.field {
                        Field::Question => QUESTION_FIELD_WEIGHT,
                        Field::Answer => ANSWER_FIELD_WEIGHT,
                    };
                    let gain = qtok.weight * field_w * idf;
                    *scores.entry(p.chunk).or_insert(0.0) += gain;
                    if !is_structural(&qtok.text) {
                        *hit_content.entry(p.chunk).or_insert(false) = true;
                    }
                }
            }
        }

        // —— 兜底① 结构词过滤 + 兜底② 最小分阈值 ——
        let mut candidates: Vec<(usize, f32)> = Vec::new();
        for (&chunk, &score) in scores.iter() {
            // 兜底①：只命中结构词的不算内容命中，剔除。
            if !hit_content.get(&chunk).copied().unwrap_or(false) {
                continue;
            }
            // 兜底②：低于最小分阈值不注入（宁可 0 命中自答）。
            if score < min_score {
                continue;
            }
            candidates.push((chunk, score));
        }
        // 分数降序；同分按块下标升序。candidates 来自 HashMap 迭代，跨进程顺序
        // 不保证——只靠「稳定排序」会保留随机的迭代顺序，同一问题在不同次启动
        // 可能注入不同的同分块。用块下标做 tie-break 保证确定性。
        candidates.sort_by(|a, b| {
            b.1.partial_cmp(&a.1)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then(a.0.cmp(&b.0))
        });

        // —— 兜底③ 同主题去重：同一 theme_tags 只留最高分 1-2 条 ——
        let mut kept: Vec<(usize, f32)> = Vec::new();
        let mut theme_counts: HashMap<String, usize> = HashMap::new();
        for (chunk, score) in candidates {
            let theme_key = self.theme_key(chunk);
            let count = theme_counts.entry(theme_key).or_insert(0);
            if *count < MAX_PER_THEME {
                *count += 1;
                kept.push((chunk, score));
            }
        }

        // —— 按预算与 top_k 裁剪 ——
        //
        // 先预算后 top_k：装不下的块跳过、**不占 top_k 名额**——否则一个超长的
        // 高分块会把名额用光，后面本来装得下的短块反而进不来。
        let mut used = 0usize;
        for (chunk_idx, _) in kept {
            if result.matched_indices.len() >= top_k {
                break;
            }
            let chunk = &self.library.chunks[chunk_idx];
            let line = format_qa_line(chunk);
            let cost = line.chars().count() + 1;
            if used + cost > budget {
                // 装不下就停：跳过这条继续试更短的，可能还能塞一条。
                continue;
            }
            if !result.matched.is_empty() {
                result.matched.push('\n');
                used += 1;
            }
            result.matched.push_str(&line);
            used += line.chars().count();
            result.matched_indices.push(chunk_idx);
        }

        result
    }

    /// 用内置最小分阈值（[`MIN_SCORE`]）检索。
    ///
    /// 保留 qa-searcher 交付时的接口形态；装配层（`settings`）需要按配置阈值
    /// 检索时走 [`retrieve_with_min_score`]。
    pub fn retrieve(&self, question: &str, budget: usize, top_k: usize) -> QaRetrieval {
        self.retrieve_with_min_score(question, budget, top_k, MIN_SCORE)
    }

    /// 便捷入口：用默认 top_k 与预算检索。
    pub fn retrieve_default(&self, question: &str) -> QaRetrieval {
        self.retrieve_with_min_score(
            question,
            QA_MATCHED_CHAR_BUDGET,
            DEFAULT_QA_TOP_K,
            MIN_SCORE,
        )
    }

    /// 块的主题键（theme_tags 排序后拼接），用于同主题去重分组。
    fn theme_key(&self, chunk_idx: usize) -> String {
        let chunk = &self.library.chunks[chunk_idx];
        let mut tags: Vec<&str> = chunk.theme_tags.iter().map(|t| t.as_str()).collect();
        tags.sort_unstable();
        tags.join("|")
    }
}

/// 把一个问答块格式化成紧凑注入行：`Q：…\nA：…`。
fn format_qa_line(chunk: &QaChunk) -> String {
    format!("Q：{}\nA：{}", chunk.question_text, chunk.answer_text)
}

// ---------------------------------------------------------------------------
// 持久化：qa_index 文件（文件指纹做新鲜度）
// ---------------------------------------------------------------------------

/// 源文件指纹：修改时间（毫秒）+ 大小。
///
/// 对齐 `Profile::is_stale_against` 的思路——QA 库是源文件的**确定性**压缩，
/// 源文件改过之后库就过期了。档案那边比的是时间戳（`organized_at` vs
/// `materials_changed_at`），QA 侧直接比源文件指纹：粒度更贴近内容
/// （mtime + size 同时变化才判过期），且不受时钟回拨影响。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceFingerprint {
    /// 源文件最后修改时间（Unix 毫秒）。
    pub mtime_ms: i64,
    /// 源文件字节数。
    pub size: u64,
}

/// QA 库的落盘形态（`qa_index.json`）。
///
/// **必须 `camelCase`**：经 Tauri IPC 与库文件往返，前端读的是 camelCase。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QaLibraryFile {
    /// 库本体（解析产物）。
    pub library: QaLibrary,
    /// 本库生成时间（Unix 毫秒）。
    pub built_at: i64,
    /// 导入时源文件的指纹。`None` = 未知（无法做过期判断，与档案
    /// `organized_at <= 0` 不算过期同思路，不误报）。
    #[serde(default)]
    pub source_fingerprint: Option<SourceFingerprint>,
}

impl QaLibraryFile {
    /// 库相对**源文件**是否过期（对齐 `Profile::is_stale_against` 的思路）。
    ///
    /// 判据：
    /// - 没有记录指纹（导入时源文件已不存在，或从字节构建）→ 不判过期；
    /// - 源文件现在 stat 不到（被删/移动）→ 不判过期（无法核实，不误报）；
    /// - 指纹与记录不一致（源文件改过）→ 过期，界面提示重新导入。
    pub fn is_stale_against(&self, source_path: impl AsRef<Path>) -> bool {
        let Some(recorded) = self.source_fingerprint else {
            return false;
        };
        match fingerprint_of(source_path.as_ref()) {
            Some(current) => current != recorded,
            None => false,
        }
    }
}

/// 读源文件指纹（mtime 毫秒 + 大小）；文件 stat 不到时返回 `None`。
pub fn fingerprint_of(path: &Path) -> Option<SourceFingerprint> {
    let meta = std::fs::metadata(path).ok()?;
    let mtime_ms = meta
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis() as i64;
    Some(SourceFingerprint {
        mtime_ms,
        size: meta.len(),
    })
}

/// 保存 QA 库文件的临时文件序号。
///
/// 与 `Settings::save` 同一思路：两个保存请求并发时（前端连点保存、设置页与
/// 命令层同时保存）不会互相覆盖临时文件，也不会因为第一个请求已经 rename 走
/// 而让第二个报「文件不存在」。固定名 `json.tmp` 在高频保存下会互踩。
static QA_TEMP_SEQ: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// 原子写入 QA 库文件：临时文件 + rename，与 `Settings::save` 同思路。
///
/// Windows 的 rename 不能覆盖已存在的目标：重试若干次，仍失败则退回复制覆盖，
/// 避免「先删旧文件再写」中途失败导致库文件整个丢失。
///
/// `source_path` 用于记录源文件指纹（可为 `None`，此时新鲜度判据自动降级为
/// 「无法核实，不判过期」）。
pub fn save_qa_index(
    library: &QaLibrary,
    path: impl AsRef<Path>,
    source_path: Option<&Path>,
    built_at: i64,
) -> Result<()> {
    let path = path.as_ref();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let file = QaLibraryFile {
        library: library.clone(),
        built_at,
        source_fingerprint: source_path.and_then(fingerprint_of),
    };
    let json = serde_json::to_string_pretty(&file)?;
    let seq = QA_TEMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let temp = path.with_extension(format!("json.tmp{seq}"));
    if let Err(error) = std::fs::write(&temp, json) {
        // 写盘失败清掉半截临时文件，不留垃圾。
        let _ = std::fs::remove_file(&temp);
        return Err(error.into());
    }
    for _ in 0..3 {
        match std::fs::rename(&temp, path) {
            Ok(()) => return Ok(()),
            Err(_) => std::thread::sleep(std::time::Duration::from_millis(30)),
        }
    }
    // 复制会直接覆盖已存在目标；失败时旧文件仍在。
    let copied = std::fs::copy(&temp, path).map(|_| ());
    let _ = std::fs::remove_file(&temp);
    copied.map_err(crate::error::CoreError::Io)
}

/// 读取 QA 库文件；文件不存在或损坏时返回 `Err`（调用方决定降级策略）。
pub fn load_qa_index(path: impl AsRef<Path>) -> Result<QaLibraryFile> {
    let raw = std::fs::read_to_string(path.as_ref())?;
    Ok(serde_json::from_str(&raw)?)
}

/// 已构建索引的缓存项。
struct CachedIndex {
    path: std::path::PathBuf,
    fingerprint: SourceFingerprint,
    index: std::sync::Arc<QaKeywordIndex>,
}

/// 索引缓存：(路径, 源文件指纹) → 索引。
///
/// ## 为什么需要
///
/// 装配层（`Settings::system_prompt_for`）此前**每个问题**都同步读一遍
/// `qa_index.json` 并重建倒排索引——库大时这段开销直接加在每次提问的链路上。
/// 索引只取决于库文件内容，按 `(path, mtime, size)` 缓存即可：文件重新导入
/// （指纹变化）或配置换了路径时自动重建；设置项（预算 / top-k / 阈值）变化
/// 不影响索引本体，无需失效。
static INDEX_CACHE: std::sync::Mutex<Option<CachedIndex>> = std::sync::Mutex::new(None);

/// 加载 QA 库并构建关键词索引，按 `(path, mtime, size)` 缓存。
///
/// 返回 `None`：文件 stat 不到 / 读取或解析失败 / 库为空。线程安全（内部
/// `Mutex`）；命中缓存时只做一次 stat，不读文件、不重建索引。公开 API 不变，
/// 装配层用它替代「每问一读一建」。
pub fn load_cached_index(path: &Path) -> Option<std::sync::Arc<QaKeywordIndex>> {
    use std::sync::Arc;

    let fingerprint = fingerprint_of(path)?;
    let mut guard = INDEX_CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(cached) = guard.as_ref()
        && cached.path == path
        && cached.fingerprint == fingerprint
    {
        return Some(Arc::clone(&cached.index));
    }
    let file = load_qa_index(path).ok()?;
    if file.library.is_empty() {
        return None;
    }
    let index = Arc::new(build_keyword_index(file.library));
    *guard = Some(CachedIndex {
        path: path.to_path_buf(),
        fingerprint,
        index: Arc::clone(&index),
    });
    Some(index)
}

/// 对比已落盘的 qa_index 文件与源文件是否过期。
///
/// `None` = 没有已落盘的库（文件不存在 / 损坏 / 未记录指纹），调用方据此
/// 不显示过期提示（与档案「没整理过不算过期」同思路）。
pub fn existing_is_stale(index_path: &Path, source_path: &Path) -> Option<bool> {
    match load_qa_index(index_path) {
        Ok(file) => Some(file.is_stale_against(source_path)),
        Err(_) => None,
    }
}

/// QA 库摘要（供界面展示导入/保存结果）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QaLibrarySummary {
    pub doc_id: String,
    /// 源文件名（展示「基于哪份文档」）。
    pub source_file: String,
    /// 导入时的源文件**完整路径**（保存时据此记录指纹；文件之后可能已被移动）。
    pub source_path: String,
    /// 切块总数（qa_pair + checklist + header）。
    pub chunk_count: usize,
    pub qa_pair_count: usize,
    pub checklist_count: usize,
    pub header_count: usize,
    /// 常驻段字符数（头部整理原则 + 检查清单），固定注入、不检索。
    pub always_chars: usize,
    /// 全库块正文总字符数（预算口径）。
    pub total_chars: usize,
    /// 解析一致性统计（编号连续性 / 空答案比例）。
    ///
    /// 经 [`QaLibraryImport::summary`] 暴露给前端：异常时提示用户检查源文档格式。
    #[serde(default)]
    pub parse_stats: QaParseStats,
}

/// 由库本体构建摘要。`source_path` 是源文件完整路径（仅记录，不校验存在）。
pub fn qa_library_summary(library: &QaLibrary, source_path: &str) -> QaLibrarySummary {
    let counts = library.counts();
    QaLibrarySummary {
        doc_id: library.doc_id.clone(),
        source_file: library.source_file.clone(),
        source_path: source_path.to_string(),
        chunk_count: counts.total(),
        qa_pair_count: counts.qa_pairs,
        checklist_count: counts.checklist,
        header_count: counts.header,
        always_chars: library.always_text().chars().count(),
        total_chars: library.chunks.iter().map(|c| c.content_char_len()).sum(),
        parse_stats: library.parse_stats,
    }
}

/// 面试题文件导入结果：摘要 + 解析出的库（前端持有，确认后调保存落盘）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QaLibraryImport {
    pub summary: QaLibrarySummary,
    pub library: QaLibrary,
    /// 已落盘的 qa_index 文件相对**本次**源文件是否过期。`None` = 没有已落盘的库。
    pub previous_stale: Option<bool>,
}

/// QA 库保存结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QaLibrarySaved {
    pub summary: QaLibrarySummary,
    /// 实际写入的 qa_index 文件路径（已回写进配置）。
    pub path: String,
}

// ---------------------------------------------------------------------------
// 解析
// ---------------------------------------------------------------------------

/// 从**字节**解析（编码识别与 [`crate::import::decode_text`] 同一口径）。
///
/// 这是「读文件」的推荐入口：源文件可能带 UTF-8 BOM（黄金语料就是），也可能是
/// 中文 Windows 上 GBK 编码的老 txt，甚至记事本存的 UTF-16。直接按 UTF-8 解
/// 会把 GBK 文件判成「不是合法 UTF-8」整份拒绝——这里复用资料导入的解码链：
/// UTF-16 BOM → UTF-8（剥 BOM）→ GBK → 有损 UTF-8 兜底。
pub fn parse_qa_bytes(bytes: &[u8], doc_id: &str, source_file: &str) -> Result<QaLibrary> {
    let text = crate::import::decode_text(bytes);
    Ok(parse_qa_document(&text, doc_id, source_file))
}

/// 从文件解析（读字节 → [`parse_qa_bytes`]，自动处理 BOM）。`source_file` 取文件名。
pub fn parse_qa_file(path: impl AsRef<Path>, doc_id: &str) -> Result<QaLibrary> {
    let path = path.as_ref();
    let bytes = std::fs::read(path)?;
    let source_file = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string();
    parse_qa_bytes(&bytes, doc_id, &source_file)
}

/// 从字符串解析成题库。**确定性、无 LLM**。
///
/// 会剥掉开头的 `\u{feff}`（防调用方已解码但未去 BOM）。规则：
/// - 形如 `一、章节名` … `十二、章节名` 的行是章节标题；
/// - 形如 `123. 题面` 的行开启一个新的问答块，其后到下一个问题行之间的非空行
///   都是它的答案段落；
/// - 第一个章节标题之前的所有非空行合成「头部整理原则」块；
/// - 第十二章的 `1. …` 条目是检查清单，合成 1 块，条目用复合键 `12-x`。
///
/// 空答案、无章节等畸形输入不会 panic，只会产出更少的块（由调用方 / 测试断言）。
pub fn parse_qa_document(raw: &str, doc_id: &str, source_file: &str) -> QaLibrary {
    let text = raw.strip_prefix('\u{feff}').unwrap_or(raw);
    let lines: Vec<&str> = text
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect();

    // 1) 定位所有章节标题行。
    let mut chapters: Vec<ChapterStart> = Vec::new();
    for (i, line) in lines.iter().enumerate() {
        if let Some((index, name)) = parse_chapter_line(line) {
            chapters.push(ChapterStart {
                line: i,
                index,
                name,
            });
        }
    }

    let mut chunks: Vec<QaChunk> = Vec::new();
    // 全局问题号：只在问答块上自增，跨第 1–11 章连续编号 1..=133。
    let mut global_no: u32 = 0;
    // 源文档编号一致性：按文档里写的编号核对（问答块跨第 1–11 章连续递增，
    // 第十二章清单从 1 起），与重排后的全局号分开统计。
    let mut numbering_gaps = 0usize;
    let mut expected_raw_no: u32 = 1;
    // 答案正文为空的问答块数。
    let mut empty_answers = 0usize;

    // 2) 头部整理原则：第一个章节标题之前的所有非空行。
    let header_end = chapters.first().map(|c| c.line).unwrap_or(lines.len());
    let header_lines: Vec<&str> = lines[..header_end]
        .iter()
        .map(|line| line.trim())
        .filter(|line| !line.is_empty())
        .collect();
    if !header_lines.is_empty() {
        chunks.push(QaChunk {
            doc_id: doc_id.to_string(),
            source_file: source_file.to_string(),
            chunk_type: QaChunkType::Header,
            chapter_name: String::new(),
            chapter_index: 0,
            question_no: "0".to_string(),
            question_text: String::new(),
            answer_text: header_lines.join("\n"),
            theme_tags: Vec::new(),
            checklist_items: Vec::new(),
        });
    }

    // 3) 逐章解析。
    for (ci, chapter) in chapters.iter().enumerate() {
        let end = chapters.get(ci + 1).map(|c| c.line).unwrap_or(lines.len());
        let body = &lines[chapter.line + 1..end];

        // 把章节正文按问题行切成若干条（问题 + 其后的答案段落）。
        let mut items: Vec<ParsedItem> = Vec::new();
        for line in body {
            if let Some((no, question)) = parse_question_line(line) {
                items.push(ParsedItem {
                    no,
                    question,
                    answers: Vec::new(),
                });
            } else if let Some(current) = items.last_mut() {
                let trimmed = line.trim();
                if !trimmed.is_empty() {
                    current.answers.push(trimmed.to_string());
                }
            }
        }

        if chapter.index == 12 {
            // 第十二章 = 检查清单：合成 1 块，条目用复合键 12-x。
            // 源编号按 1..n 核对（正文编号从 1 重启是这一章的正常形态）。
            let mut expected_item_no = 1u32;
            for item in &items {
                if item.no != expected_item_no {
                    numbering_gaps += 1;
                }
                expected_item_no = item.no.saturating_add(1);
            }
            let checklist_items: Vec<ChecklistItem> = items
                .iter()
                .map(|item| ChecklistItem {
                    key: format!("12-{}", item.no),
                    text: item.question.clone(),
                })
                .collect();
            let answer_text = checklist_items
                .iter()
                .map(|c| c.text.as_str())
                .collect::<Vec<_>>()
                .join("\n");
            chunks.push(QaChunk {
                doc_id: doc_id.to_string(),
                source_file: source_file.to_string(),
                chunk_type: QaChunkType::Checklist,
                chapter_name: chapter.name.clone(),
                chapter_index: chapter.index,
                question_no: "12".to_string(),
                question_text: String::new(),
                answer_text,
                theme_tags: theme_tags(&chapter.name),
                checklist_items,
            });
        } else {
            // 第一至十一章 = 一问一答，每个问题一块。
            for item in items {
                if item.no != expected_raw_no {
                    numbering_gaps += 1;
                }
                // 断点后按源文档的下一个号重新对齐：连续错乱只记一次，不连锁计数。
                expected_raw_no = item.no.saturating_add(1);
                if item.answers.is_empty() {
                    empty_answers += 1;
                }
                global_no += 1;
                chunks.push(QaChunk {
                    doc_id: doc_id.to_string(),
                    source_file: source_file.to_string(),
                    chunk_type: QaChunkType::QaPair,
                    chapter_name: chapter.name.clone(),
                    chapter_index: chapter.index,
                    question_no: global_no.to_string(),
                    question_text: item.question,
                    answer_text: item.answers.join("\n"),
                    theme_tags: theme_tags(&chapter.name),
                    checklist_items: Vec::new(),
                });
            }
        }
    }

    let parse_stats = QaParseStats {
        numbering_continuous: numbering_gaps == 0,
        numbering_gaps,
        empty_answers,
        empty_answer_ratio: if global_no == 0 {
            0.0
        } else {
            empty_answers as f32 / global_no as f32
        },
    };
    if !parse_stats.numbering_continuous || parse_stats.empty_answers > 0 {
        tracing::warn!(
            gaps = parse_stats.numbering_gaps,
            empty_answers = parse_stats.empty_answers,
            "面试题解析发现源文档编号不连续或存在空答案，请检查文档格式（章节应为「一、」…「十二、」，问题行应为「1. 题面」）"
        );
    }

    QaLibrary {
        doc_id: doc_id.to_string(),
        source_file: source_file.to_string(),
        chunks,
        parse_stats,
    }
}

/// 章节起点（内部用）。
struct ChapterStart {
    line: usize,
    index: u8,
    name: String,
}

/// 解析中的一个问答条目（内部用）。
struct ParsedItem {
    no: u32,
    question: String,
    answers: Vec<String>,
}

/// 中文数字（一…十二）→ 章号。只认到十二（本语料共 12 章）。
fn cn_numeral(s: &str) -> Option<u8> {
    Some(match s {
        "一" => 1,
        "二" => 2,
        "三" => 3,
        "四" => 4,
        "五" => 5,
        "六" => 6,
        "七" => 7,
        "八" => 8,
        "九" => 9,
        "十" => 10,
        "十一" => 11,
        "十二" => 12,
        _ => return None,
    })
}

/// 识别章节标题行：`一、章节名` → `(1, "章节名")`。
///
/// 只认「纯中文数字 + 、」开头，避免把正文里含「、」的行误判成章节
/// （如「删除重复问答、金融项目模板…」左半段不是纯数字，会被拒）。
fn parse_chapter_line(line: &str) -> Option<(u8, String)> {
    let s = line.trim();
    let (left, right) = s.split_once('、')?;
    let index = cn_numeral(left.trim())?;
    let name = right.trim();
    if name.is_empty() {
        return None;
    }
    Some((index, name.to_string()))
}

/// 识别问题行：`123. 题面` → `(123, "题面")`。
///
/// 规则：行首是纯 ASCII 数字 + `.`，点后有非空文本。用「第一个 `.` 之前的
/// 部分必须全是数字」来等价于正则 `^\d+\.`——这样 `resp = requests.post(`、
/// `app.tar.gz`、`logcat.log` 这类含点但不是问题的行都不会误判。
fn parse_question_line(line: &str) -> Option<(u32, String)> {
    let s = line.trim();
    let dot = s.find('.')?;
    let (num_part, rest) = s.split_at(dot);
    if num_part.is_empty() || !num_part.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let no: u32 = num_part.parse().ok()?;
    // rest 以 '.' 开头；取其后文本。
    let text = rest[1..].trim();
    if text.is_empty() {
        return None;
    }
    Some((no, text.to_string()))
}

/// 从章节名确定性派生主题标签：按「与 / 、 / `/` / 空白」切分、转小写、去重。
///
/// 例：「接口测试与网络基础」→ `["接口测试", "网络基础"]`；
/// 「UI 自动化与 Selenium/Appium」→ `["ui", "自动化", "selenium", "appium"]`。
fn theme_tags(chapter_name: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for segment in
        chapter_name.split(|c: char| c == '与' || c == '、' || c == '/' || c.is_whitespace())
    {
        let tag = segment.trim().to_lowercase();
        if !tag.is_empty() && !out.contains(&tag) {
            out.push(tag);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 黄金样例：E:\资料\软件测试面试题_最终版.txt 的原样字节副本（保留 BOM 与 CRLF）。
    /// 用它跑真实语料的黄金断言；小而合成的 [`SAMPLE`] 负责不依赖外部文件的机制测试。
    const GOLDEN_BYTES: &[u8] = include_bytes!("../tests/fixtures/qa_sample.txt");

    fn golden() -> QaLibrary {
        parse_qa_bytes(GOLDEN_BYTES, "qa-demo", "软件测试面试题_最终版.txt")
            .expect("黄金样例应能解析")
    }

    // ---- 黄金样例（真实语料） ----

    #[test]
    fn golden_fixture_keeps_bom() {
        assert!(
            GOLDEN_BYTES.starts_with(&[0xEF, 0xBB, 0xBF]),
            "fixture 应保留 UTF-8 BOM，以真正验证 utf-8-sig 路径"
        );
    }

    #[test]
    fn golden_chunk_counts_are_135() {
        let lib = golden();
        let counts = lib.counts();
        assert_eq!(counts.header, 1, "头部整理原则应 1 块");
        assert_eq!(counts.checklist, 1, "检查清单应合成 1 块");
        assert_eq!(counts.qa_pairs, 133, "一问一答应 133 块");
        assert_eq!(counts.total(), 135, "切块总数应为 135");
        assert_eq!(lib.chunks.len(), 135);
    }

    #[test]
    fn golden_question_no_is_1_to_133() {
        let lib = golden();
        let nos: Vec<u32> = lib
            .qa_pairs()
            .map(|c| c.question_no.parse().expect("问答块问题号应为数字"))
            .collect();
        assert_eq!(nos.len(), 133);
        // 连续且唯一，恰为 1..=133
        let mut sorted = nos.clone();
        sorted.sort_unstable();
        sorted.dedup();
        assert_eq!(sorted, (1..=133).collect::<Vec<_>>());
    }

    #[test]
    fn golden_checklist_composite_keys() {
        let lib = golden();
        let checklist = lib
            .chunks
            .iter()
            .find(|c| c.chunk_type == QaChunkType::Checklist)
            .expect("应有检查清单块");
        let keys: Vec<&str> = checklist
            .checklist_items
            .iter()
            .map(|i| i.key.as_str())
            .collect();
        assert_eq!(
            keys,
            vec![
                "12-1", "12-2", "12-3", "12-4", "12-5", "12-6", "12-7", "12-8"
            ],
            "第十二章编号重启应转成复合键 12-1..12-8"
        );
        assert_eq!(checklist.chapter_index, 12);
        assert_eq!(checklist.question_no, "12");
        assert_eq!(checklist.checklist_items.len(), 8);
    }

    #[test]
    fn golden_chunk_char_range_is_63_to_277() {
        let lib = golden();
        let mut min = usize::MAX;
        let mut max = 0;
        for chunk in &lib.chunks {
            let n = chunk.content_char_len();
            assert!(
                (63..=277).contains(&n),
                "块 {}（{:?}）字符数 {} 越界 63–277",
                chunk.question_no,
                chunk.chunk_type,
                n
            );
            min = min.min(n);
            max = max.max(n);
        }
        assert_eq!(min, 63, "最短块应 63 字符");
        assert_eq!(max, 277, "最长块应 277 字符");
    }

    #[test]
    fn golden_no_empty_answers() {
        let lib = golden();
        for chunk in lib.qa_pairs() {
            assert!(
                !chunk.question_text.trim().is_empty(),
                "问题 {} 题面为空",
                chunk.question_no
            );
            assert!(
                !chunk.answer_text.trim().is_empty(),
                "问题 {} 答案为空",
                chunk.question_no
            );
        }
    }

    #[test]
    fn golden_bom_stripped_from_header() {
        let lib = golden();
        let header = lib
            .chunks
            .iter()
            .find(|c| c.chunk_type == QaChunkType::Header)
            .expect("应有头部块");
        assert!(
            header.answer_text.starts_with("软件测试面试题"),
            "BOM 应被剥离，头部首行应是正文"
        );
        assert!(
            !header.answer_text.contains('\u{feff}'),
            "正文里不应残留 BOM 字符"
        );
        assert_eq!(header.content_char_len(), 97, "头部整理原则应 97 字符");
    }

    #[test]
    fn golden_isolated_或_merged_into_answer() {
        let lib = golden();
        let q65 = lib.find("65").expect("应有第 65 题（如何查看端口占用）");
        assert!(q65.question_text.contains("端口"));
        assert!(
            q65.answer_text.lines().any(|l| l.trim() == "或"),
            "第 281 行孤立「或」应并入答案"
        );
    }

    #[test]
    fn golden_multi_paragraph_answers_intact() {
        let lib = golden();
        // 第 1 题：两段答案都要完整保留。
        let q1 = lib.find("1").expect("应有第 1 题");
        assert_eq!(q1.answer_paragraphs(), 2);
        assert!(q1.answer_text.contains("需求分析"));
        assert!(q1.answer_text.contains("实际回答时"));
        // 第 61 题：13 行命令，是语料里段落最多的答案。
        let q61 = lib.find("61").expect("应有第 61 题");
        assert_eq!(q61.answer_paragraphs(), 13);
        // 全库最多 13 段；多段落答案共 27 条。
        let max_paras = lib
            .qa_pairs()
            .map(|c| c.answer_paragraphs())
            .max()
            .unwrap_or(0);
        assert_eq!(max_paras, 13);
        let multi = lib.qa_pairs().filter(|c| c.answer_paragraphs() > 1).count();
        assert_eq!(multi, 27, "多段落答案应为 27 条");
    }

    #[test]
    fn golden_no_out_of_range_chapters() {
        let lib = golden();
        for chunk in &lib.chunks {
            assert!(
                chunk.chapter_index <= 12,
                "章节越界：{}",
                chunk.chapter_index
            );
        }
        for chunk in lib.qa_pairs() {
            assert!(
                (1..=11).contains(&chunk.chapter_index),
                "问答块章节应在 1–11：{}",
                chunk.chapter_index
            );
        }
        // 元数据齐备。
        for chunk in &lib.chunks {
            assert_eq!(chunk.doc_id, "qa-demo");
            assert_eq!(chunk.source_file, "软件测试面试题_最终版.txt");
        }
    }

    // ---- 机制测试（小合成样例，不依赖外部文件） ----

    const SAMPLE: &str = "测试标题\n整理原则一行。\n\n一、第一章\n\n1. 问题一？\n答案一第一段。\n\n答案一第二段。\n\n2. 问题二？\n答案二。\n\n二、第二章\n\n3. 问题三？\n答案三。\n\n十二、最后检查\n\n1. 检查一。\n2. 检查二。\n";

    #[test]
    fn sample_counts_and_composite_keys() {
        let lib = parse_qa_document(SAMPLE, "d", "s");
        assert_eq!(lib.counts().header, 1);
        assert_eq!(lib.counts().qa_pairs, 3);
        assert_eq!(lib.counts().checklist, 1);
        assert_eq!(lib.counts().total(), 5);

        let checklist = lib
            .chunks
            .iter()
            .find(|c| c.chunk_type == QaChunkType::Checklist)
            .unwrap();
        let keys: Vec<&str> = checklist
            .checklist_items
            .iter()
            .map(|i| i.key.as_str())
            .collect();
        assert_eq!(keys, vec!["12-1", "12-2"]);
    }

    #[test]
    fn bom_is_stripped_from_string_input() {
        let with_bom = format!("\u{feff}{SAMPLE}");
        let without = parse_qa_document(SAMPLE, "d", "s");
        let parsed = parse_qa_document(&with_bom, "d", "s");
        assert_eq!(parsed.chunks, without.chunks);
        let header = parsed
            .chunks
            .iter()
            .find(|c| c.chunk_type == QaChunkType::Header)
            .unwrap();
        assert!(header.answer_text.starts_with("测试标题"));
        assert!(!header.answer_text.contains('\u{feff}'));
    }

    #[test]
    fn bom_is_stripped_from_bytes_input() {
        let mut bytes = vec![0xEF, 0xBB, 0xBF];
        bytes.extend_from_slice(SAMPLE.as_bytes());
        let parsed = parse_qa_bytes(&bytes, "d", "s").unwrap();
        assert_eq!(parsed.counts().total(), 5);
    }

    #[test]
    fn isolated_或_kept_in_answer() {
        let doc = "一、X\n\n1. 问？\n命令一\n或\n命令二\n";
        let lib = parse_qa_document(doc, "d", "s");
        let q = lib.find("1").unwrap();
        assert!(q.answer_text.lines().any(|l| l.trim() == "或"));
        // 不应被当成新问题（仍只有 1 个问答块）。
        assert_eq!(lib.counts().qa_pairs, 1);
    }

    #[test]
    fn multi_paragraph_answer_not_split() {
        let doc = "一、X\n\n1. 问？\n第一段。\n\n第二段。\n\n2. 下一问？\n答。\n";
        let lib = parse_qa_document(doc, "d", "s");
        let q1 = lib.find("1").unwrap();
        assert_eq!(q1.answer_paragraphs(), 2);
        assert!(q1.answer_text.contains("第一段"));
        assert!(q1.answer_text.contains("第二段"));
        assert_eq!(lib.counts().qa_pairs, 2);
    }

    #[test]
    fn question_line_heuristics_do_not_misfire() {
        // 这些含点的行不应被当成问题行。
        for line in [
            "resp = requests.post(",
            "app.tar.gz",
            "adb logcat -v time > logcat.log",
            "LIMIT 6, 16;",
            "200 成功；201 创建成功；",
        ] {
            assert!(
                parse_question_line(line).is_none(),
                "不应把 {:?} 判成问题行",
                line
            );
        }
        // 真问题行应能识别。
        assert_eq!(
            parse_question_line("123. 题面内容？"),
            Some((123, "题面内容？".to_string()))
        );
    }

    // ---- 关键词索引与检索（qa-searcher） ----

    use crate::profile::tokenize_weighted;

    fn golden_index() -> QaKeywordIndex {
        build_keyword_index(golden())
    }

    /// 按 question_no 找块在 `chunks` 中的下标（qa_pair 的 question_no 全局唯一）。
    fn chunk_index(lib: &QaLibrary, no: &str) -> usize {
        lib.chunks
            .iter()
            .position(|c| c.question_no == no)
            .unwrap_or_else(|| panic!("应能找到问题号 {no} 的块"))
    }

    // ---- tokenizer 升级（profile 与 QA 共享） ----

    #[test]
    fn tokenize_weighted_drops_stop_words() {
        let toks = tokenize_weighted("怎么压测如何做");
        let texts: Vec<&str> = toks.iter().map(|t| t.text.as_str()).collect();
        // 「怎么」「如何」是停用词，不应出现。
        assert!(
            !texts.contains(&"怎么"),
            "停用词「怎么」应被丢弃：{texts:?}"
        );
        assert!(
            !texts.contains(&"如何"),
            "停用词「如何」应被丢弃：{texts:?}"
        );
    }

    #[test]
    fn tokenize_weighted_downweights_generic_words() {
        let toks = tokenize_weighted("测试流程");
        let test_tok = toks
            .iter()
            .find(|t| t.text == "测试")
            .expect("应有「测试」");
        let flow_tok = toks
            .iter()
            .find(|t| t.text == "流程")
            .expect("应有「流程」");
        // 「测试」「流程」是泛化降权词，权重 0.3。
        assert_eq!(test_tok.weight, 0.3, "「测试」应降权到 0.3");
        assert_eq!(flow_tok.weight, 0.3, "「流程」应降权到 0.3");
    }

    #[test]
    fn tokenize_weighted_adds_compound_terms() {
        let toks = tokenize_weighted("讲一下 TCP 三次握手的过程");
        let compound = toks
            .iter()
            .find(|t| t.text == "三次握手")
            .expect("应提取复合术语「三次握手」");
        assert_eq!(compound.weight, 2.0, "复合术语应给 2.0 权重加成");
        // 复合术语的二元组仍保留（不覆盖）。
        assert!(
            toks.iter().any(|t| t.text == "三次"),
            "二元组「三次」应保留"
        );
    }

    #[test]
    fn tokenize_weighted_keeps_english_words() {
        let toks = tokenize_weighted("用 JMeter 压测");
        assert!(
            toks.iter().any(|t| t.text == "jmeter"),
            "英文整词 JMeter 应保留（小写）：{:?}",
            toks.iter().map(|t| &t.text).collect::<Vec<_>>()
        );
    }

    // ---- 索引构建 ----

    #[test]
    fn build_keyword_index_indexes_all_qa_pairs() {
        let idx = golden_index();
        assert_eq!(idx.indexed_count(), 133, "应索引全部 133 个问答块");
        // 常驻段（清单/头部）不参与检索，但仍在 library 里。
        assert_eq!(idx.library().counts().total(), 135);
    }

    // ---- 20 题覆盖 12 章，断言期望章节/条目在 top-3 ----

    /// (检索问题, 期望命中的问题号, 期望章节序号)。
    /// 覆盖第 1-11 章的问答块；第 12 章是检查清单（常驻段），单独测。
    const RETRIEVAL_CASES: &[(&str, &str, u8)] = &[
        // 一、测试基础与项目流程
        ("软件测试的基本流程", "1", 1),
        ("冒烟测试和回归测试的区别", "6", 1),
        // 二、缺陷管理与问题定位
        ("一个高质量缺陷单包含什么", "17", 2),
        ("如何判断前端还是后端问题", "22", 2),
        // 三、接口测试与网络基础
        ("接口测试的基本流程", "29", 3),
        ("什么是幂等性怎么测试", "33", 3),
        ("TCP 三次握手", "42", 3),
        // 四、数据库与 SQL
        ("INNER JOIN 和 LEFT JOIN 的区别", "49", 4),
        ("什么是事务 ACID 是什么", "58", 4),
        // 五、Linux 常用题
        ("如何查看端口占用", "65", 5),
        ("文件权限怎么理解和修改", "67", 5),
        // 六、Python 基础
        ("浅拷贝和深拷贝的区别", "78", 6),
        // 七、UI 自动化与 Selenium/Appium
        ("Selenium 常见定位方式有哪些", "90", 7),
        // 八、性能测试与 JMeter
        ("性能测试的目的是什么", "98", 8),
        ("基准负载压力稳定性测试的区别", "99", 8),
        // 九、APP 测试与 ADB
        ("Monkey 稳定性测试怎么做", "113", 9),
        // 十、场景设计题
        ("登录功能怎么测试", "116", 10),
        ("支付功能怎么测试", "120", 10),
        // 十一、综合与团队管理
        ("如何保证项目测试质量", "125", 11),
    ];

    #[test]
    fn retrieval_20_cases_hit_expected_in_top3() {
        let lib = golden();
        let idx = build_keyword_index(lib.clone());

        for (query, expect_no, expect_chapter) in RETRIEVAL_CASES {
            let r = idx.retrieve_default(query);
            let expect_idx = chunk_index(&lib, expect_no);

            // 断言期望条目在 top-3。
            let pos = r.matched_indices.iter().position(|&i| i == expect_idx);
            assert!(
                pos.is_some() && pos.unwrap() < 3,
                "问题「{query}」期望条目 {expect_no}（第 {expect_chapter} 章）应在 top-3，\
                 实际命中顺序 {:?}，matched 前 3：{:?}",
                r.matched_indices,
                r.matched_indices
                    .iter()
                    .take(3)
                    .map(|&i| &lib.chunks[i].question_no)
                    .collect::<Vec<_>>()
            );

            // 断言命中的确实是期望章节的块。
            let hit = &lib.chunks[expect_idx];
            assert_eq!(
                hit.chapter_index, *expect_chapter,
                "问题「{query}」期望章节 {expect_chapter}，实际块章节 {}",
                hit.chapter_index
            );
        }
    }

    #[test]
    fn retrieval_chapter12_checklist_in_always_section() {
        // 第 12 章是检查清单，常驻注入（不检索）。断言常驻段包含清单内容。
        let idx = golden_index();
        let r = idx.retrieve_default("面试前最后要检查什么");
        assert!(
            r.always.contains("能脱稿讲清一个完整项目"),
            "常驻段应包含第 12 章检查清单内容：{}",
            r.always
        );
        // 清单块不参与检索命中。
        let checklist_idx = idx
            .library()
            .chunks
            .iter()
            .position(|c| c.chunk_type == QaChunkType::Checklist)
            .unwrap();
        assert!(
            !r.matched_indices.contains(&checklist_idx),
            "检查清单块不应出现在检索命中里"
        );
    }

    // ---- 延迟 <5ms ----

    #[test]
    fn retrieval_latency_under_5ms() {
        let idx = golden_index();
        // 预热一次（避免首次哈希表分配计入）。
        idx.retrieve_default("接口测试的流程");

        let start = std::time::Instant::now();
        let iterations = 200;
        for i in 0..iterations {
            let q = if i % 2 == 0 {
                "TCP 三次握手的过程"
            } else {
                "JMeter 怎么压测"
            };
            idx.retrieve_default(q);
        }
        let elapsed = start.elapsed();
        let per_call_us = elapsed.as_micros() as f64 / iterations as f64;
        eprintln!("QA 检索平均延迟：{per_call_us:.1} µs/次（{elapsed:?} / {iterations}）");
        assert!(
            per_call_us < 5_000.0,
            "单次检索延迟应 <5ms，实测 {per_call_us:.1} µs"
        );
    }

    // ---- 三重兜底 ----

    #[test]
    fn structural_only_question_returns_empty_matched() {
        // 「项目」「经验」都是结构词，单独命中不构成相关性 → 0 命中（自答兜底）。
        let idx = golden_index();
        let r = idx.retrieve_default("项目经验");
        assert!(
            r.matched.is_empty(),
            "只命中结构词应 0 命中，实际：{}",
            r.matched
        );
        // 常驻段仍保留。
        assert!(!r.always.is_empty());
    }

    #[test]
    fn unrelated_question_returns_empty_matched() {
        // 与题库无关的问题应 0 命中，不硬塞。
        let idx = golden_index();
        let r = idx.retrieve_default("量子计算的基本原理");
        assert!(
            r.matched.is_empty(),
            "无关问题应 0 命中，实际：{}",
            r.matched
        );
    }

    #[test]
    fn theme_dedup_limits_same_chapter() {
        // 同一章（同一 theme_tags）的命中最多保留 MAX_PER_THEME(2) 条。
        let lib = golden();
        let idx = build_keyword_index(lib.clone());
        // 「接口测试」命中集中在第 3 章（theme_tags 相同）。
        let r = idx.retrieve_default("接口测试 接口关联 接口断言 接口用例 接口异常");
        let chapter3: Vec<usize> = r
            .matched_indices
            .iter()
            .copied()
            .filter(|i| lib.chunks[*i].chapter_index == 3)
            .collect();
        assert!(
            chapter3.len() <= 2,
            "同主题（第 3 章）去重后应 ≤2 条，实际 {:?}",
            chapter3
        );
    }

    #[test]
    fn budget_trims_matched_section() {
        let idx = golden_index();
        // 预算 0 被 clamp 到下限（100），不会静默返回空命中，也不会无界注入。
        let r = idx.retrieve("接口测试的流程", 0, 5);
        assert!(
            !r.matched.is_empty(),
            "预算 0 应被 clamp 到下限而不是静默返回空：{}",
            r.matched
        );
        assert!(
            r.matched.chars().count() <= 100,
            "clamp 到下限后命中段不应超过 100 字，实际 {} 字",
            r.matched.chars().count()
        );
        // 正常预算：命中段不超过预算。
        let r = idx.retrieve("接口测试的流程", 200, 5);
        assert!(
            r.matched.chars().count() <= 200,
            "命中段应不超预算，实际 {} 字",
            r.matched.chars().count()
        );
    }

    #[test]
    fn top_k_limits_matched_count() {
        let lib = golden();
        let idx = build_keyword_index(lib.clone());
        let r = idx.retrieve("接口测试 网络 TCP 缺陷 数据库 SQL", 1000, 3);
        assert!(
            r.matched_indices.len() <= 3,
            "top_k=3 应限制命中条数，实际 {} 条",
            r.matched_indices.len()
        );
    }

    #[test]
    fn retrieval_to_prompt_has_sections() {
        let idx = golden_index();
        let r = idx.retrieve_default("接口测试的流程");
        let prompt = r.to_prompt();
        assert!(prompt.contains("面试常备要点"), "应含常驻段标题");
        assert!(prompt.contains("参考问答"), "应含命中段标题");
    }

    // ---- 最小分阈值可配置（retrieve_with_min_score） ----

    #[test]
    fn retrieve_with_min_score_matches_builtin_threshold() {
        let idx = golden_index();
        let builtin = idx.retrieve("接口测试的流程", QA_MATCHED_CHAR_BUDGET, DEFAULT_QA_TOP_K);
        let explicit = idx.retrieve_with_min_score(
            "接口测试的流程",
            QA_MATCHED_CHAR_BUDGET,
            DEFAULT_QA_TOP_K,
            MIN_SCORE,
        );
        assert_eq!(builtin, explicit, "内置阈值应与显式传 MIN_SCORE 完全一致");
    }

    #[test]
    fn retrieve_with_min_score_filters_below_threshold() {
        let idx = golden_index();
        // 阈值拉到不可能达到的高度：命中段为空，常驻段不受影响。
        let strict = idx.retrieve_with_min_score("接口测试的流程", 1_000, 5, 999.0);
        assert!(
            strict.matched.is_empty(),
            "阈值 999 应滤掉全部命中：{}",
            strict.matched
        );
        assert!(!strict.always.is_empty(), "常驻段固定注入，不受阈值影响");
        // 阈值降到 0：有内容命中的块都会进（结构词过滤仍然生效）。
        let loose = idx.retrieve_with_min_score("接口测试的流程", 1_000, 5, 0.0);
        assert!(
            !loose.matched.is_empty(),
            "阈值 0 时相关问答应命中，实际：{}",
            loose.matched
        );
    }

    // ---- 持久化：load/save 与指纹新鲜度 ----

    /// 临时目录（带进程号，避免同机并发测试互踩）。
    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("hint-qa-index-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("建临时目录");
        dir
    }

    #[test]
    fn save_and_load_roundtrip_keeps_library_and_fingerprint() {
        let dir = temp_dir("roundtrip");
        let source = dir.join("面试题.txt");
        std::fs::write(&source, SAMPLE).expect("写源文件");
        let lib = parse_qa_document(SAMPLE, "d", "面试题.txt");
        let path = dir.join("qa_index.json");

        save_qa_index(&lib, &path, Some(&source), 1_700_000_000_000).expect("保存 QA 库文件");
        let loaded = load_qa_index(&path).expect("加载 QA 库文件");

        assert_eq!(loaded.library, lib, "往返后库本体应逐字段一致");
        assert_eq!(loaded.built_at, 1_700_000_000_000);
        let fp = loaded.source_fingerprint.expect("应记录源文件指纹");
        let current = fingerprint_of(&source).expect("源文件应能 stat");
        assert_eq!(fp, current, "记录的指纹应与源文件当前指纹一致");
        assert!(!loaded.is_stale_against(&source), "源文件没改时应判新鲜");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stale_detection_flags_modified_source() {
        let dir = temp_dir("stale");
        let source = dir.join("面试题.txt");
        std::fs::write(&source, SAMPLE).expect("写源文件");
        let lib = parse_qa_document(SAMPLE, "d", "面试题.txt");
        let path = dir.join("qa_index.json");
        save_qa_index(&lib, &path, Some(&source), 1).expect("保存");
        let loaded = load_qa_index(&path).expect("加载");
        assert!(!loaded.is_stale_against(&source), "源文件没改时不该判过期");

        // 改写源文件（长度也变 → 指纹必然不同，不受 mtime 分辨率影响）。
        let modified = format!("{SAMPLE}\n\n补问：额外内容，让文件变长。\n");
        std::fs::write(&source, modified).expect("改源文件");
        assert!(
            loaded.is_stale_against(&source),
            "源文件改过后库应判过期（对齐 is_stale_against 思路）"
        );
        // existing_is_stale 走同一判据。
        assert_eq!(existing_is_stale(&path, &source), Some(true));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stale_detection_silent_when_unknown() {
        let dir = temp_dir("unknown");
        let lib = parse_qa_document(SAMPLE, "d", "s.txt");
        let path = dir.join("qa_index.json");

        // ① 保存时没给源文件路径（指纹未记录）→ 不判过期（无法核实，不误报）。
        save_qa_index(&lib, &path, None, 1).expect("保存（无源路径）");
        let loaded = load_qa_index(&path).expect("加载");
        assert!(
            loaded.source_fingerprint.is_none(),
            "无源路径时不应记录指纹"
        );
        assert!(!loaded.is_stale_against(dir.join("不存在.txt")));

        // ② 记录了指纹但源文件后来被删 → stat 不到 → 不判过期。
        let source = dir.join("面试题.txt");
        std::fs::write(&source, SAMPLE).expect("写源文件");
        save_qa_index(&lib, &path, Some(&source), 1).expect("保存（有源路径）");
        std::fs::remove_file(&source).expect("删源文件");
        let loaded = load_qa_index(&path).expect("加载");
        assert!(
            !loaded.is_stale_against(&source),
            "源文件 stat 不到时不该判过期（与档案 materials_changed_at 未知同思路）"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_qa_index_rejects_missing_file() {
        let dir = temp_dir("missing");
        let err = load_qa_index(dir.join("不存在.json")).expect_err("缺失文件应报错");
        assert!(!err.to_string().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn summary_counts_match_library_counts() {
        let lib = golden();
        let summary = qa_library_summary(&lib, "E:\\资料\\软件测试面试题_最终版.txt");
        let counts = lib.counts();
        assert_eq!(summary.doc_id, "qa-demo");
        assert_eq!(summary.source_file, "软件测试面试题_最终版.txt");
        assert_eq!(summary.source_path, "E:\\资料\\软件测试面试题_最终版.txt");
        assert_eq!(summary.chunk_count, 135);
        assert_eq!(summary.qa_pair_count, 133);
        assert_eq!(summary.checklist_count, 1);
        assert_eq!(summary.header_count, 1);
        assert_eq!(summary.always_chars, lib.always_text().chars().count());
        assert_eq!(
            summary.total_chars,
            lib.chunks
                .iter()
                .map(|c| c.content_char_len())
                .sum::<usize>()
        );
        assert_eq!(summary.chunk_count, counts.total());
    }

    /// 常驻段有字符预算上限：无章节行的文档会被整篇当成一个 Header 块，
    /// 没有上限就会把整份文档灌进每轮提示词。
    #[test]
    fn always_text_respects_char_budget() {
        let long_header = "整理原则".repeat(QA_ALWAYS_CHAR_BUDGET); // 远超预算
        let lib = QaLibrary {
            doc_id: "d".into(),
            source_file: "f".into(),
            chunks: vec![QaChunk {
                doc_id: "d".into(),
                source_file: "f".into(),
                chunk_type: QaChunkType::Header,
                chapter_name: String::new(),
                chapter_index: 0,
                question_no: "0".into(),
                question_text: String::new(),
                answer_text: long_header,
                theme_tags: Vec::new(),
                checklist_items: Vec::new(),
            }],
            parse_stats: QaParseStats::default(),
        };
        let text = lib.always_text();
        assert!(
            text.chars().count() <= QA_ALWAYS_CHAR_BUDGET,
            "常驻段超预算：{} 字 > {}",
            text.chars().count(),
            QA_ALWAYS_CHAR_BUDGET
        );
    }

    // ---- 确定性 / 编码回退 / 解析一致性 / 索引缓存 ----

    /// 同分候选的顺序必须确定：按块下标升序，不随 HashMap 迭代顺序漂移。
    ///
    /// ## 为什么需要
    ///
    /// `candidates` 来自 `scores: HashMap` 的迭代，顺序跨进程不保证。只做
    /// 「稳定排序」会保留这个随机顺序——同一问题在不同次启动可能注入不同的
    /// 同分块，用户看到前后两次回答引用了不同资料，却没有任何代码改动。
    #[test]
    fn equal_score_candidates_are_ordered_by_chunk_index() {
        // 两章各一条内容完全相同的问答 → 打分相同；主题标签不同，不会被去重。
        let doc =
            "一、甲章\n\n1. 相同问题？\n相同答案。\n\n二、乙章\n\n2. 相同问题？\n相同答案。\n";
        let lib = parse_qa_document(doc, "d", "s");
        let idx = build_keyword_index(lib.clone());
        let r = idx.retrieve_with_min_score("相同问题", 10_000, 5, 0.0);
        assert_eq!(r.matched_indices.len(), 2);
        assert!(
            r.matched_indices[0] < r.matched_indices[1],
            "同分候选应按块下标升序，实际 {:?}",
            r.matched_indices
        );
        // 多次检索结果一致。
        for _ in 0..5 {
            let again = idx.retrieve_with_min_score("相同问题", 10_000, 5, 0.0);
            assert_eq!(again.matched_indices, r.matched_indices);
        }
    }

    /// GBK 编码的面试题文件必须能解析（中文 Windows 的老 txt 很多是 GBK）。
    ///
    /// 此前 `parse_qa_bytes` 只收 UTF-8，GBK 文件整份报「不是合法 UTF-8」。
    #[test]
    fn parse_qa_bytes_falls_back_to_gbk() {
        let text = "一、编码\n\n1. GBK 问题？\nGBK 答案。\n";
        let (bytes, _, had_errors) = encoding_rs::GBK.encode(text);
        assert!(!had_errors, "测试样本应能无损编码为 GBK");
        let lib = parse_qa_bytes(&bytes, "d", "gbk.txt").expect("GBK 文件应能解析");
        assert_eq!(lib.counts().qa_pairs, 1);
        assert_eq!(lib.find("1").unwrap().question_text, "GBK 问题？");
    }

    /// 源文档编号跳号 / 空答案要被统计出来（供界面提示格式问题）。
    #[test]
    fn parse_stats_report_gaps_and_empty_answers() {
        // 编号从 1 直接跳到 3 → 1 个断点；第 3 题没有答案 → 空答案 1 条。
        let doc = "一、X\n\n1. 问题一？\n答案一。\n\n3. 问题三？\n\n";
        let lib = parse_qa_document(doc, "d", "s");
        let stats = lib.parse_stats;
        assert!(!stats.numbering_continuous, "跳号应被识别");
        assert_eq!(stats.numbering_gaps, 1);
        assert_eq!(stats.empty_answers, 1);
        assert!((stats.empty_answer_ratio - 0.5).abs() < 1e-6);
        // 摘要里同样带出统计（经 QaLibraryImport.summary 供前端消费）。
        let summary = qa_library_summary(&lib, "x.txt");
        assert_eq!(summary.parse_stats, stats);
    }

    /// 黄金语料解析干净：编号连续、无空答案。
    #[test]
    fn golden_parse_stats_are_clean() {
        let stats = golden().parse_stats;
        assert!(stats.numbering_continuous, "黄金语料编号应连续");
        assert_eq!(stats.numbering_gaps, 0);
        assert_eq!(stats.empty_answers, 0);
    }

    /// 预算装不下的高分块不能占用 top_k 名额（后面的短块要能进来）。
    #[test]
    fn budget_skips_do_not_consume_top_k_slots() {
        let long_answer = "长".repeat(300);
        let doc = format!(
            "一、甲章\n\n1. 关键词 长块？\n{long_answer}\n\n二、乙章\n\n2. 关键词 短块？\n短答案。\n"
        );
        let lib = parse_qa_document(&doc, "d", "s");
        let idx = build_keyword_index(lib.clone());
        // 预算 80 只够短块（长块正文 300+ 字，分数更高排前面）。
        let r = idx.retrieve_with_min_score("关键词 长块", 80, 1, 0.0);
        assert!(
            r.matched_indices
                .iter()
                .all(|&i| lib.chunks[i].question_text.contains("短块")),
            "预算装不下的块不该占 top_k 名额：{:?}",
            r.matched_indices
        );
        assert!(!r.matched_indices.is_empty(), "短块应被注入");
    }

    /// 索引缓存：文件不变时复用，文件变化后重建，文件删除返回 None。
    #[test]
    fn load_cached_index_rebuilds_only_when_file_changes() {
        let dir = temp_dir("cache");
        let source = dir.join("面试题.txt");
        let path = dir.join("qa_index.json");
        std::fs::write(&source, SAMPLE).expect("写源文件");
        let lib = parse_qa_document(SAMPLE, "d", "面试题.txt");
        save_qa_index(&lib, &path, Some(&source), 1).expect("保存");

        let first = load_cached_index(&path).expect("应能加载");
        assert_eq!(first.indexed_count(), lib.counts().qa_pairs);
        let again = load_cached_index(&path).expect("应命中缓存");
        assert!(
            std::sync::Arc::ptr_eq(&first, &again),
            "文件未变化时应复用同一个索引（不重建）"
        );

        // 重新导入（文件变大 → 指纹变化）→ 必须重建。
        let bigger = format!("{SAMPLE}\n\n三、第三章\n\n9. 新增问题？\n新增答案。\n");
        let lib2 = parse_qa_document(&bigger, "d", "面试题.txt");
        save_qa_index(&lib2, &path, Some(&source), 2).expect("重存");
        let rebuilt = load_cached_index(&path).expect("应能重新加载");
        assert!(
            !std::sync::Arc::ptr_eq(&first, &rebuilt),
            "文件变化后必须重建索引"
        );
        assert!(rebuilt.indexed_count() > first.indexed_count());

        // 文件删除 → None（调用方整段跳过 QA 注入）。
        std::fs::remove_file(&path).expect("删库文件");
        assert!(load_cached_index(&path).is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
