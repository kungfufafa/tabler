use tauri::State;

use crate::error::AppError;
use crate::state::AppState;

#[tauri::command]
pub async fn get_settings(state: State<'_, AppState>) -> Result<serde_json::Value, AppError> {
    Ok(serde_json::Value::Object(state.appdb.get_settings()?))
}

#[tauri::command]
pub async fn set_setting(
    state: State<'_, AppState>,
    key: String,
    value: serde_json::Value,
) -> Result<(), AppError> {
    state.appdb.set_setting(&key, &value)
}

#[tauri::command]
pub async fn compare_and_set_settings(
    state: State<'_, AppState>,
    expected: serde_json::Map<String, serde_json::Value>,
    values: serde_json::Map<String, serde_json::Value>,
) -> Result<bool, AppError> {
    state.appdb.compare_and_set_settings(&expected, &values)
}
