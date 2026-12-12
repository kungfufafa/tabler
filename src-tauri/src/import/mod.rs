//! Import (File ▸ Import): the CSV wizard (`csvimport`), JSON files through the same wizard
//! (`jsonimport`, read by `jsonread`) and SQL dumps (`dump`), with their shared text decoding
//! (`text`), the CSV reader (`csvread`) and type / delimiter detection (`detect`).

pub mod csvimport;
pub mod csvread;
pub mod detect;
pub mod dump;
pub mod jsonimport;
pub mod jsonread;
mod source_revision;
pub mod text;

pub use csvimport::{preview_csv, run_csv_import};
pub use dump::{
    preview_dump, preview_dump_with_encoding, run_sql_import, run_sql_import_with_encoding,
};
pub use jsonimport::{preview_json, run_json_import, scan_json_keys};

#[cfg(test)]
mod tests;
