#!/usr/bin/env python3
import os
import sys
import glob
import re
import shutil
import stat
import time
import json
import argparse
import sqlite3
from pathlib import Path

UUID_RE = re.compile(r'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$')


def get_antigravity_dir():
    return os.path.expanduser('~/.gemini/antigravity')


def get_brain_dir():
    return os.path.join(get_antigravity_dir(), 'brain')


def get_conversations_dir():
    return os.path.join(get_antigravity_dir(), 'conversations')


def get_annotations_dir():
    return os.path.join(get_antigravity_dir(), 'annotations')


def get_presence_dir():
    return os.path.join(get_antigravity_dir(), 'presence')


def get_summaries_db_path():
    return os.path.join(get_antigravity_dir(), 'conversation_summaries.db')


def remove_readonly(func, path, excinfo):
    """Handles readonly files (like Go build caches or git packfiles)."""
    try:
        os.chmod(path, stat.S_IWRITE)
        func(path)
    except Exception:
        pass


def get_latest_mtime(path):
    """Returns the latest modification time of a directory or its files."""
    latest = os.path.getmtime(path)
    if os.path.isfile(path):
        return latest
    for root, dirs, files in os.walk(path):
        for f in files:
            fp = os.path.join(root, f)
            try:
                m = os.path.getmtime(fp)
                if m > latest:
                    latest = m
            except Exception:
                pass
    return latest


def get_directory_size(path):
    if os.path.isfile(path):
        try:
            return os.path.getsize(path)
        except Exception:
            return 0
    total = 0
    for root, dirs, files in os.walk(path):
        for f in files:
            fp = os.path.join(root, f)
            try:
                total += os.path.getsize(fp)
            except Exception:
                pass
    return total


def _read_varint(buf, pos):
    shift = 0
    val = 0
    n = len(buf)
    while pos < n:
        b = buf[pos]
        pos += 1
        val |= (b & 0x7F) << shift
        if not (b & 0x80):
            return val, pos
        shift += 7
        if shift > 63:
            raise ValueError("varint overflow")
    raise ValueError("truncated varint")


def parse_protobuf_wire_fields(blob):
    """Parses top-level protobuf wire fields into {field_num: [values...]}."""
    fields = {}
    if not blob:
        return fields
    pos = 0
    n = len(blob)
    while pos < n:
        key, pos = _read_varint(blob, pos)
        field_num = key >> 3
        wire_type = key & 0x07
        if wire_type == 0:
            val, pos = _read_varint(blob, pos)
        elif wire_type == 1:
            if pos + 8 > n:
                raise ValueError("truncated 64-bit field")
            val = blob[pos:pos + 8]
            pos += 8
        elif wire_type == 2:
            length, pos = _read_varint(blob, pos)
            if pos + length > n:
                raise ValueError("truncated length-delimited field")
            val = blob[pos:pos + length]
            pos += length
        elif wire_type == 5:
            if pos + 4 > n:
                raise ValueError("truncated 32-bit field")
            val = blob[pos:pos + 4]
            pos += 4
        else:
            raise ValueError(f"unsupported protobuf wire type {wire_type}")
        fields.setdefault(field_num, []).append(val)
    return fields


def _decode_uuid_field(fields, field_num):
    for raw in fields.get(field_num, []):
        if isinstance(raw, (bytes, bytearray)):
            try:
                s = bytes(raw).decode('utf-8', errors='strict').strip()
                if UUID_RE.match(s):
                    return s.lower()
            except UnicodeDecodeError:
                continue
    return None


def inspect_trajectory_db_metadata(db_path):
    """
    Authoritatively inspects a conversation `.db` file via `trajectory_metadata_blob`.
    Subagent `.db` files carry protobuf field 5 (parent_conversation_id) and/or field 17 (nesting_depth >= 1).
    Main sessions carry fields [1, 2, 3, 6, ...] without field 5 or field 17.
    """
    result = {
        'readable': False,
        'has_blob': False,
        'is_subagent': False,
        'parent_id': None,
        'root_id': None,
        'nesting_depth': None,
        'error': None,
    }
    conn = None
    try:
        uri_base = Path(db_path).resolve().as_uri()
        row = None
        for query in ('?mode=ro&immutable=1', '?mode=ro'):
            try:
                conn = sqlite3.connect(uri_base + query, uri=True, timeout=2.0)
                cur = conn.cursor()
                row = cur.execute(
                    "SELECT data FROM trajectory_metadata_blob WHERE id = 'main' LIMIT 1"
                ).fetchone()
                if row is None:
                    row = cur.execute("SELECT data FROM trajectory_metadata_blob LIMIT 1").fetchone()
                result['readable'] = True
                if row is not None and row[0]:
                    break
                conn.close()
                conn = None
            except sqlite3.Error as inner_err:
                if conn is not None:
                    try:
                        conn.close()
                    except Exception:
                        pass
                    conn = None
                if query == '?mode=ro':
                    raise inner_err
        if row is None or not row[0]:
            return result
        blob = bytes(row[0])
        fields = parse_protobuf_wire_fields(blob)
        result['has_blob'] = True
        result['parent_id'] = _decode_uuid_field(fields, 5)
        result['root_id'] = _decode_uuid_field(fields, 6)
        depth_vals = fields.get(17, [])
        if depth_vals and isinstance(depth_vals[0], int):
            result['nesting_depth'] = depth_vals[0]
        result['is_subagent'] = bool(result['parent_id']) or (
            result['nesting_depth'] is not None and result['nesting_depth'] >= 1
        )
        return result
    except (PermissionError, OSError, sqlite3.Error, ValueError) as e:
        result['error'] = str(e)
        return result
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


def load_summaries_state(db_path):
    """Loads indexed and currently-running conversation IDs from conversation_summaries.db."""
    indexed_uuids = set()
    running_uuids = set()
    conn = None
    try:
        if not os.path.exists(db_path):
            return indexed_uuids, running_uuids, False
        uri = Path(db_path).resolve().as_uri() + '?mode=ro'
        conn = sqlite3.connect(uri, uri=True, timeout=2.0)
        rows = conn.execute(
            "SELECT conversation_id, status, not_fully_idle FROM conversation_summaries"
        ).fetchall()
        for cid, status, not_fully_idle in rows:
            if not cid:
                continue
            c_lower = str(cid).strip().lower()
            if not UUID_RE.match(c_lower):
                continue
            indexed_uuids.add(c_lower)
            if status == 'CASCADE_RUN_STATUS_RUNNING' or not_fully_idle == 1:
                running_uuids.add(c_lower)
        return indexed_uuids, running_uuids, True
    except (PermissionError, OSError, sqlite3.Error):
        return indexed_uuids, running_uuids, False
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


def collect_subagent_uuids(transcript_files, current_uuid=None):
    subagent_uuids = set()
    uuid_pattern = re.compile(
        r'(?:\\?"|")conversationId(?:\\?"|")\s*:\s*(?:\\?"|")'
        r'([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})(?:\\?"|")'
    )
    current_lower = current_uuid.lower() if current_uuid else None

    for filepath in transcript_files:
        if not os.path.exists(filepath):
            continue
        try:
            with open(filepath, 'r', encoding='utf-8', errors='ignore') as f:
                for line in f:
                    if 'invoke_subagent' in line or 'conversationId' in line:
                        for match in uuid_pattern.findall(line):
                            m_lower = match.lower()
                            if current_lower and m_lower == current_lower:
                                continue
                            subagent_uuids.add(m_lower)
        except Exception:
            pass

    return subagent_uuids


def collect_summoned_uuids(transcript_files, current_uuid=None):
    summoned_uuids = set()
    current_lower = current_uuid.lower() if current_uuid else None
    for filepath in transcript_files:
        if not os.path.exists(filepath):
            continue
        try:
            with open(filepath, 'r', encoding='utf-8', errors='ignore') as f:
                for line in f:
                    try:
                        step = json.loads(line)
                        if step.get('type') == 'USER_INPUT':
                            content = step.get('content', '')
                            if 'Execute Task ID:' in content:
                                uuid = os.path.basename(
                                    os.path.dirname(os.path.dirname(os.path.dirname(filepath)))
                                ).lower()
                                if current_lower and uuid == current_lower:
                                    pass
                                else:
                                    summoned_uuids.add(uuid)
                            break
                    except json.JSONDecodeError:
                        continue
        except Exception:
            pass

    return summoned_uuids


def _safe_list_db_files(conversations_dir):
    try:
        if not os.path.isdir(conversations_dir):
            return [], False
        entries = []
        for name in os.listdir(conversations_dir):
            if name.endswith('.db'):
                stem = name[:-3].lower()
                if UUID_RE.match(stem):
                    entries.append((stem, os.path.join(conversations_dir, name)))
        return entries, True
    except (PermissionError, OSError):
        return [], False


def _gather_artifact_paths(uuid, brain_dir, conversations_dir, annotations_dir, presence_dir, include_db_artifacts=True):
    brain_path = os.path.join(brain_dir, uuid)
    has_brain = False
    try:
        has_brain = os.path.exists(brain_path) and os.path.isdir(brain_path)
    except (PermissionError, OSError):
        has_brain = False

    extra_files = []
    if include_db_artifacts:
        candidate_files = [
            os.path.join(conversations_dir, f'{uuid}.db'),
            os.path.join(conversations_dir, f'{uuid}.db-wal'),
            os.path.join(conversations_dir, f'{uuid}.db-shm'),
            os.path.join(conversations_dir, f'{uuid}.pb'),
            os.path.join(annotations_dir, f'{uuid}.pbtxt'),
        ]
        for fp in candidate_files:
            try:
                if os.path.exists(fp) and os.path.isfile(fp):
                    extra_files.append(fp)
            except (PermissionError, OSError):
                pass
        try:
            if os.path.isdir(presence_dir):
                for fp in glob.glob(os.path.join(presence_dir, f'{uuid}*')):
                    if os.path.isfile(fp):
                        extra_files.append(fp)
        except (PermissionError, OSError):
            pass

    return (brain_path if has_brain else None), extra_files


def main():
    parser = argparse.ArgumentParser(
        description="Clean up orphaned subagents and summoned agents from ~/.gemini/antigravity/{brain,conversations,annotations,presence}."
    )
    parser.add_argument("--session", "-s", help="Scope cleanup strictly to subagents spawned by the specified parent session UUID.")
    parser.add_argument("--all-sessions", action="store_true", help="Perform global scan across all conversation directories and .db files.")
    parser.add_argument("--exclude", help="UUID to exclude from deletion (e.g. current conversation ID).")
    parser.add_argument("--min-age-hours", type=float, default=1.0, help="Minimum age in hours for targets to be cleaned (default: 1.0h; pass 0 to disable).")
    parser.add_argument("--regular-only", action="store_true", help="Only clean standard invoke_subagent spawned subagents.")
    parser.add_argument("--summoned-only", action="store_true", help="Only clean PVE-summoned independent agents.")
    parser.add_argument("--quiet", "-q", action="store_true", help="Run silently without printing scan progress.")
    parser.add_argument("--dry-run", "-n", action="store_true", help="Scan and display targets without deleting.")

    args = parser.parse_args()

    current_uuid = args.exclude or os.path.basename(os.getenv('GEMINI_AGENT_BRAIN_DIR', ''))
    current_lower = current_uuid.lower() if current_uuid else ''
    session_lower = args.session.lower() if args.session else ''

    brain_dir = get_brain_dir()
    conversations_dir = get_conversations_dir()
    annotations_dir = get_annotations_dir()
    presence_dir = get_presence_dir()
    summaries_db_path = get_summaries_db_path()

    def log(msg):
        if not args.quiet:
            print(msg)

    log("=== Antigravity Subagent Cleanup ===")
    log(f"Brain Storage : {brain_dir}")
    log(f"DB Storage    : {conversations_dir}")
    if args.session:
        log(f"Session Scope : {args.session} (Isolated Cleanup, Min Age: {args.min_age_hours}h)")
    else:
        log(f"Session Scope : All Sessions (Global, Min Age: {args.min_age_hours}h)")
    if current_uuid:
        log(f"Excluding Self: {current_uuid}")
    log("-" * 50)

    if args.session:
        session_transcript = os.path.join(brain_dir, args.session, '.system_generated', 'logs', 'transcript.jsonl')
        transcript_files = [session_transcript]
    else:
        transcript_files = glob.glob(os.path.join(brain_dir, '*', '.system_generated', 'logs', 'transcript.jsonl'))

    targets = set()
    db_meta_cache = {}

    if not args.summoned_only:
        log("Scanning for standard subagent signatures...")
        subagents = collect_subagent_uuids(transcript_files, current_uuid)
        log(f"  Found {len(subagents)} recorded standard subagent(s) in transcripts.")
        targets.update(subagents)

    if not args.regular_only and not args.session:
        log("Scanning for PVE-summoned agent signatures...")
        summoned = collect_summoned_uuids(transcript_files, current_uuid)
        log(f"  Found {len(summoned)} recorded summoned agent(s).")
        targets.update(summoned)

    db_entries, conv_accessible = _safe_list_db_files(conversations_dir)
    if conv_accessible and not args.summoned_only:
        db_subagent_matches = 0
        for uuid, db_file in db_entries:
            if uuid == current_lower or (session_lower and uuid == session_lower):
                continue
            meta = inspect_trajectory_db_metadata(db_file)
            db_meta_cache[uuid] = meta
            if meta['is_subagent']:
                if session_lower:
                    if meta['root_id'] == session_lower or meta['parent_id'] == session_lower:
                        targets.add(uuid)
                        db_subagent_matches += 1
                else:
                    targets.add(uuid)
                    db_subagent_matches += 1
        log(f"  Found {db_subagent_matches} verified subagent trajectory DB(s).")
    elif not conv_accessible and not args.summoned_only:
        log("  [Info] conversations/ directory inaccessible in current sandbox; skipping .db metadata scan.")

    indexed_uuids, running_uuids, summaries_accessible = load_summaries_state(summaries_db_path)

    cleanup_plan = []
    total_bytes = 0
    total_dirs = 0
    total_db_files = 0
    total_aux_files = 0
    total_summary_rows = 0
    protected_main = 0
    protected_running = 0
    now = time.time()
    min_age_seconds = args.min_age_hours * 3600 if args.min_age_hours > 0 else 0

    for uuid in sorted(targets):
        if uuid == current_lower or (session_lower and uuid == session_lower):
            continue
        if uuid in running_uuids:
            protected_running += 1
            log(f"  [Protected Running] {uuid} is active/running in SQLite, skipping.")
            continue

        db_file = os.path.join(conversations_dir, f'{uuid}.db')
        db_exists = False
        try:
            db_exists = conv_accessible and os.path.exists(db_file) and os.path.isfile(db_file)
        except (PermissionError, OSError):
            db_exists = False

        meta = db_meta_cache.get(uuid)
        if db_exists and meta is None:
            meta = inspect_trajectory_db_metadata(db_file)
            db_meta_cache[uuid] = meta

        # Authoritative main-conversation protection
        if meta is not None and meta['readable'] and meta['has_blob'] and not meta['is_subagent']:
            protected_main += 1
            log(f"  [Protected Main] {uuid} is a main session in trajectory_metadata_blob, skipping.")
            continue
        if db_exists and meta is not None and not meta['readable'] and uuid in indexed_uuids:
            protected_main += 1
            log(f"  [Protected Locked/Indexed] {uuid} DB unreadable and present in SQLite index, skipping.")
            continue

        include_db_artifacts = conv_accessible and (meta is None or not db_exists or meta.get('is_subagent', False))
        if uuid in indexed_uuids and not (meta and meta.get('is_subagent')):
            # Do not delete indexed rows/dirs unless .db metadata explicitly confirms subagent status
            protected_main += 1
            log(f"  [Protected Indexed] {uuid} is in SQLite index without subagent DB confirmation, skipping.")
            continue

        brain_path, extra_files = _gather_artifact_paths(
            uuid,
            brain_dir,
            conversations_dir,
            annotations_dir,
            presence_dir,
            include_db_artifacts=include_db_artifacts,
        )
        purge_summary_row = bool(summaries_accessible and uuid in indexed_uuids and meta and meta.get('is_subagent'))

        if not brain_path and not extra_files and not purge_summary_row:
            continue

        # Unified age check across brain/ + .db* + annotations + presence
        mtimes = []
        if brain_path:
            try:
                mtimes.append(get_latest_mtime(brain_path))
            except Exception:
                pass
        for fp in extra_files:
            try:
                if fp.endswith('.db-shm'):
                    continue
                if fp.endswith('.db-wal') and os.path.getsize(fp) == 0:
                    continue
                mtimes.append(os.path.getmtime(fp))
            except Exception:
                pass
        if min_age_seconds > 0 and mtimes:
            latest_mtime = max(mtimes)
            age_seconds = now - latest_mtime
            if age_seconds < min_age_seconds:
                log(f"  [Protected] {uuid} was active recently ({(age_seconds / 3600):.1f}h ago < {args.min_age_hours}h), skipping.")
                continue

        sz = get_directory_size(brain_path) if brain_path else 0
        for fp in extra_files:
            try:
                sz += os.path.getsize(fp)
            except Exception:
                pass

        db_count = sum(1 for fp in extra_files if os.path.dirname(fp) == conversations_dir)
        aux_count = len(extra_files) - db_count

        total_bytes += sz
        if brain_path:
            total_dirs += 1
        total_db_files += db_count
        total_aux_files += aux_count
        if purge_summary_row:
            total_summary_rows += 1

        cleanup_plan.append({
            'uuid': uuid,
            'brain_path': brain_path,
            'extra_files': extra_files,
            'purge_summary_row': purge_summary_row,
            'bytes': sz,
            'db_count': db_count,
            'aux_count': aux_count,
        })

    log("-" * 50)
    log(
        f"Targets: {len(cleanup_plan)} subagent(s) "
        f"[brain dirs: {total_dirs}, conv files: {total_db_files}, aux files: {total_aux_files}, "
        f"sqlite rows: {total_summary_rows}] ({total_bytes / (1024 * 1024):.2f} MB)"
    )
    log(f"Protected: {protected_main} main/indexed session(s), {protected_running} running session(s)")

    if not cleanup_plan:
        log("No eligible orphaned subagent artifacts found on disk. Clean!")
        return

    if args.dry_run:
        print(
            f"[Dry Run] {len(cleanup_plan)} target(s) "
            f"(dirs={total_dirs}, conv_files={total_db_files}, aux_files={total_aux_files}, "
            f"sqlite_rows={total_summary_rows}, protected_main={protected_main}, protected_running={protected_running}, "
            f"total={total_bytes / (1024 * 1024):.2f} MB):"
        )
        for item in cleanup_plan:
            tags = []
            if item['brain_path']:
                tags.append('brain')
            if item['db_count']:
                tags.append(f"conv:{item['db_count']}")
            if item['aux_count']:
                tags.append(f"aux:{item['aux_count']}")
            if item['purge_summary_row']:
                tags.append('sqlite')
            print(f"  - {item['uuid']} [{','.join(tags)}] ({item['bytes'] / (1024 * 1024):.2f} MB)")
        return

    deleted_targets = 0
    deleted_dirs = 0
    deleted_files = 0
    freed_bytes = 0
    uuids_for_sqlite = []

    for item in cleanup_plan:
        uuid = item['uuid']
        target_ok = True
        target_freed = 0

        if item['brain_path']:
            try:
                dir_sz = get_directory_size(item['brain_path'])
                shutil.rmtree(item['brain_path'], onerror=remove_readonly)
                if os.path.exists(item['brain_path']):
                    target_ok = False
                else:
                    deleted_dirs += 1
                    target_freed += dir_sz
            except Exception as e:
                target_ok = False
                print(f"[Error] Failed to remove brain/{uuid}: {e}")

        for fp in item['extra_files']:
            try:
                f_sz = os.path.getsize(fp) if os.path.exists(fp) else 0
                os.unlink(fp)
                deleted_files += 1
                target_freed += f_sz
            except FileNotFoundError:
                pass
            except Exception as e:
                target_ok = False
                print(f"[Error] Failed to remove {fp}: {e}")

        if item['purge_summary_row'] and target_ok:
            uuids_for_sqlite.append(uuid)

        if target_freed > 0 or target_ok:
            deleted_targets += 1
            freed_bytes += target_freed
            log(f"✓ Removed: {uuid} ({target_freed / (1024 * 1024):.2f} MB)")

    deleted_sqlite_rows = 0
    if uuids_for_sqlite:
        conn = None
        try:
            conn = sqlite3.connect(summaries_db_path, timeout=10.0)
            placeholders = ','.join('?' for _ in uuids_for_sqlite)
            cur = conn.cursor()
            cur.execute(f"DELETE FROM conversation_summaries WHERE conversation_id IN ({placeholders})", uuids_for_sqlite)
            deleted_sqlite_rows = cur.rowcount if cur.rowcount is not None and cur.rowcount >= 0 else len(uuids_for_sqlite)
            cur.execute(f"DELETE FROM conversations_fts WHERE conversation_id IN ({placeholders})", uuids_for_sqlite)
            conn.commit()
        except Exception as e:
            print(f"[Error] Failed to purge SQLite summary rows: {e}")
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    log("-" * 50)
    log(
        f"Cleanup complete! Targets: {deleted_targets}, brain dirs: {deleted_dirs}, "
        f"files: {deleted_files}, sqlite rows: {deleted_sqlite_rows}, "
        f"freed {freed_bytes / (1024 * 1024):.2f} MB."
    )


if __name__ == "__main__":
    main()
