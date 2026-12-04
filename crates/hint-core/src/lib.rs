pub mod audio;
pub mod capture;
pub mod diagnostics;
pub mod error;
pub mod import;
pub mod license;
pub mod llm;
pub mod pipeline;
pub mod profile;
pub mod proxy;
pub mod qa_index;
pub mod secret;
pub mod session;
pub mod settings;
pub mod stt;
pub mod update;

pub use error::{CoreError, Result};
pub use llm::{ChatRequest, ChatResponse};
pub use profile::{Fact, FactKind, Profile, Retrieval};
pub use qa_index::{
    ChecklistItem, QaChunk, QaChunkType, QaCounts, QaKeywordIndex, QaLibrary, QaLibraryFile,
    QaLibraryImport, QaLibrarySaved, QaLibrarySummary, QaParseStats, QaRetrieval,
    SourceFingerprint, build_keyword_index, existing_is_stale, fingerprint_of, load_cached_index,
    load_qa_index, parse_qa_bytes, parse_qa_document, parse_qa_file, qa_library_summary,
    save_qa_index,
};
pub use settings::{
    AnswerStyle, InterviewMode, OverlayBounds, ProviderKind, Settings, ThemeKind, TriggerMode,
};
pub use update::{
    UpdateCheckCache, UpdateInfo, check_latest, download_installer, is_newer,
    prune_stale_installers,
};
