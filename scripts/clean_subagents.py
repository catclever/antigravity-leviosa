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
from datetime import datetime, timezone
from pathlib import Path

UUID_RE = re.compile(r'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$')
LEADING_UUID_RE = re.compile(
    r'^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})(?:[._-].*)?$'
)


def get_antigravity_dir():
    return os.environ.get('AGY_WORKSPACE_ROOT') or os.path.expanduser('~/.gemini/antigravity')


def get_cli_dir():
    return os.environ.get('AGY_CLI_ROOT') or os.path.expanduser('~/.gemini/antigravity-cli')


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
    Always tries `?mode=ro&immutable=1` first so `.db-shm` mtime is never touched.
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


def _parse_sqlite_timestamp(raw_val, epoch_str):
    """Parses SQLite timestamp into UTC epoch seconds, returning None if unparseable."""
    if epoch_str is not None:
        try:
            return float(epoch_str)
        except (ValueError, TypeError):
            pass
    if raw_val is None:
        return None
    if isinstance(raw_val, (int, float)):
        val = float(raw_val)
        return val / 1000.0 if val > 1e12 else val
    s = str(raw_val).strip()
    if not s:
        return None
    try:
        val = float(s)
        return val / 1000.0 if val > 1e12 else val
    except ValueError:
        pass
    try:
        iso = s.replace(' ', 'T')
        if iso.endswith('Z'):
            iso = iso[:-1] + '+00:00'
        dt = datetime.fromisoformat(iso)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp()
    except ValueError:
        return None


def load_summaries_state(db_path):
    """
    Loads indexed conversation IDs, currently-running conversation IDs, and SQLite-declared
    subagent rows (`nesting_depth > 0` or non-empty `parent_conversation_id`) from conversation_summaries.db.
    """
    indexed_uuids = set()
    running_uuids = set()
    subagent_rows = {}
    conn = None
    try:
        if not os.path.exists(db_path):
            return indexed_uuids, running_uuids, subagent_rows, False
        uri_base = Path(db_path).resolve().as_uri()
        rows = None
        for query in ('?mode=ro', '?mode=ro&immutable=1'):
            try:
                conn = sqlite3.connect(uri_base + query, uri=True, timeout=2.0)
                rows = conn.execute(
                    """
                    SELECT
                        conversation_id,
                        status,
                        not_fully_idle,
                        nesting_depth,
                        parent_conversation_id,
                        last_modified_time,
                        strftime('%s', last_modified_time)
                    FROM conversation_summaries
                    """
                ).fetchall()
                break
            except sqlite3.Error as inner_err:
                if conn is not None:
                    try:
                        conn.close()
                    except Exception:
                        pass
                    conn = None
                if query == '?mode=ro&immutable=1':
                    raise inner_err
        if rows is None:
            return indexed_uuids, running_uuids, subagent_rows, False

        for cid, status, not_fully_idle, nesting_depth, parent_id, last_mod_raw, last_mod_epoch in rows:
            if not cid:
                continue
            c_lower = str(cid).strip().lower()
            if not UUID_RE.match(c_lower):
                continue
            indexed_uuids.add(c_lower)
            is_running = (status == 'CASCADE_RUN_STATUS_RUNNING') or (str(not_fully_idle) == '1')
            if is_running:
                running_uuids.add(c_lower)

            parent_clean = str(parent_id).strip().lower() if parent_id else ''
            try:
                depth_num = int(nesting_depth) if nesting_depth is not None else 0
            except (ValueError, TypeError):
                depth_num = 0
            if depth_num > 0 or parent_clean:
                subagent_rows[c_lower] = {
                    'uuid': c_lower,
                    'parent_id': parent_clean if UUID_RE.match(parent_clean) else None,
                    'nesting_depth': depth_num,
                    'is_running': is_running,
                    'last_modified_ts': _parse_sqlite_timestamp(last_mod_raw, last_mod_epoch),
                }
        return indexed_uuids, running_uuids, subagent_rows, True
    except (PermissionError, OSError, sqlite3.Error):
        return indexed_uuids, running_uuids, subagent_rows, False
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


def _safe_scan_conversations_dir(conversations_dir):
    """
    Returns (db_entries, existing_conv_uuids, accessible).
    `existing_conv_uuids` contains lowercase UUIDs that have a `.db` or `.pb` file.
    If `conversations_dir` does not exist at all, returns ([], set(), True) so callers
    can distinguish non-existent directories from sandbox PermissionError.
    """
    try:
        if not os.path.exists(conversations_dir):
            return [], set(), True
        if not os.path.isdir(conversations_dir):
            return [], set(), False
        db_entries = []
        existing_conv_uuids = set()
        for name in os.listdir(conversations_dir):
            if name.endswith('.db'):
                stem = name[:-3].lower()
                if UUID_RE.match(stem):
                    db_entries.append((stem, os.path.join(conversations_dir, name)))
                    existing_conv_uuids.add(stem)
            elif name.endswith('.pb'):
                stem = name[:-3].lower()
                if UUID_RE.match(stem):
                    existing_conv_uuids.add(stem)
        return db_entries, existing_conv_uuids, True
    except (PermissionError, OSError):
        return [], set(), False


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


def _empty_root_result(root_dir, enabled):
    return {
        'rootDir': root_dir,
        'enabled': enabled,
        'exists': os.path.isdir(root_dir) if enabled else False,
        'deletedTargets': 0,
        'deletedDirs': 0,
        'deletedConvFiles': 0,
        'deletedAuxFiles': 0,
        'deletedOrphanAuxFiles': 0,
        'deletedSqliteRows': 0,
        'deletedGhostSqliteRows': 0,
        'freedBytes': 0,
        'protectedMain': 0,
        'protectedRunning': 0,
        'protectedRecent': 0,
        'deletedUuids': [],
    }


def _scan_orphan_aux_files(
    annotations_dir,
    presence_dir,
    existing_conv_uuids,
    running_uuids,
    current_lower,
    planned_extra_files,
    now,
    min_age_seconds,
):
    """
    Scans `annotations/` and `presence/` for expired orphan files whose leading UUID stem
    has no live `conversations/<uuid>.db` or `.pb`, is not excluded, and is not running.
    """
    orphan_plan = []
    for aux_dir in (annotations_dir, presence_dir):
        try:
            if not os.path.isdir(aux_dir):
                continue
            entries = os.listdir(aux_dir)
        except (PermissionError, OSError):
            continue

        for name in sorted(entries):
            m = LEADING_UUID_RE.match(name)
            if not m:
                continue
            stem_uuid = m.group(1).lower()
            fp = os.path.join(aux_dir, name)
            try:
                if not os.path.isfile(fp):
                    continue
                real_fp = os.path.realpath(fp)
                if real_fp in planned_extra_files:
                    continue
                if stem_uuid == current_lower or stem_uuid in running_uuids or stem_uuid in existing_conv_uuids:
                    continue
                if min_age_seconds > 0:
                    age_seconds = now - os.path.getmtime(fp)
                    if age_seconds < min_age_seconds:
                        continue
                sz = os.path.getsize(fp)
                orphan_plan.append({
                    'path': fp,
                    'uuid': stem_uuid,
                    'bytes': sz,
                })
            except (PermissionError, OSError):
                continue

    return orphan_plan


def process_root(root_name, root_dir, args, current_lower, session_lower, is_global_mode, log, err_log):
    """
    Scans and cleans a single Antigravity storage root (`ide` or `cli`) with unified
    authoritative Protobuf main-session protection, running/recent protection,
    ghost SQLite subagent row cleanup, and optional orphan aux cleanup.
    """
    res = _empty_root_result(root_dir, enabled=True)
    if not os.path.isdir(root_dir):
        res['exists'] = False
        return res
    res['exists'] = True

    brain_dir = os.path.join(root_dir, 'brain')
    conversations_dir = os.path.join(root_dir, 'conversations')
    annotations_dir = os.path.join(root_dir, 'annotations')
    presence_dir = os.path.join(root_dir, 'presence')
    summaries_db_path = os.path.join(root_dir, 'conversation_summaries.db')

    log(f"[{root_name}] Root Storage  : {root_dir}")
    log(f"[{root_name}] Brain Storage : {brain_dir}")
    log(f"[{root_name}] DB Storage    : {conversations_dir}")

    if session_lower and root_name == 'ide':
        session_transcript = os.path.join(brain_dir, args.session, '.system_generated', 'logs', 'transcript.jsonl')
        transcript_files = [session_transcript]
    else:
        transcript_files = glob.glob(os.path.join(brain_dir, '*', '.system_generated', 'logs', 'transcript.jsonl'))

    targets = set()
    db_meta_cache = {}

    if not args.summoned_only:
        subagents = collect_subagent_uuids(transcript_files, current_lower or None)
        if subagents:
            log(f"[{root_name}] Found {len(subagents)} recorded standard subagent(s) in transcripts.")
        targets.update(subagents)

    if not args.regular_only and not session_lower:
        summoned = collect_summoned_uuids(transcript_files, current_lower or None)
        if summoned:
            log(f"[{root_name}] Found {len(summoned)} recorded summoned agent(s).")
        targets.update(summoned)

    db_entries, existing_conv_uuids, conv_accessible = _safe_scan_conversations_dir(conversations_dir)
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
        log(f"[{root_name}] Found {db_subagent_matches} verified subagent trajectory DB(s).")
    elif not conv_accessible and not args.summoned_only:
        log(f"[{root_name}] [Info] conversations/ directory inaccessible in current sandbox; skipping .db metadata scan.")

    indexed_uuids, running_uuids, sqlite_subagent_rows, summaries_accessible = load_summaries_state(summaries_db_path)

    # Also include SQLite-declared subagents that have brain/ or .pb on disk (even if .db was pruned)
    if summaries_accessible and not args.summoned_only:
        for cid, row_info in sqlite_subagent_rows.items():
            if cid == current_lower or (session_lower and cid == session_lower):
                continue
            if session_lower and row_info.get('parent_id') != session_lower:
                continue
            has_brain = os.path.isdir(os.path.join(brain_dir, cid))
            has_conv = cid in existing_conv_uuids
            if has_brain or has_conv:
                targets.add(cid)

    cleanup_plan = []
    planned_extra_files = set()
    protected_main_set = set()
    protected_running_set = set()
    protected_recent_set = set()
    now = time.time()
    min_age_seconds = args.min_age_hours * 3600.0 if args.min_age_hours > 0 else 0.0

    for uuid in sorted(targets):
        if uuid == current_lower or (session_lower and uuid == session_lower):
            continue
        if uuid in running_uuids:
            protected_running_set.add(uuid)
            log(f"[{root_name}]   [Protected Running] {uuid} is active/running in SQLite, skipping.")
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

        # Authoritative main-conversation protection (applies identically to IDE & CLI main sessions)
        if meta is not None and meta['readable'] and meta['has_blob'] and not meta['is_subagent']:
            protected_main_set.add(uuid)
            log(f"[{root_name}]   [Protected Main] {uuid} is a main session in trajectory_metadata_blob, skipping.")
            continue
        if db_exists and meta is not None and not meta['readable'] and uuid in indexed_uuids:
            protected_main_set.add(uuid)
            log(f"[{root_name}]   [Protected Locked/Indexed] {uuid} DB unreadable and present in SQLite index, skipping.")
            continue

        sqlite_confirmed_subagent = (not db_exists) and (uuid in sqlite_subagent_rows)
        db_confirmed_subagent = bool(meta and meta.get('is_subagent'))

        if uuid in indexed_uuids and not db_confirmed_subagent and not sqlite_confirmed_subagent:
            # Never delete indexed rows/dirs unless .db metadata or SQLite subagent columns confirm subagent status
            protected_main_set.add(uuid)
            log(f"[{root_name}]   [Protected Indexed] {uuid} is in SQLite index without subagent confirmation, skipping.")
            continue

        include_db_artifacts = conv_accessible and (meta is None or not db_exists or db_confirmed_subagent)
        brain_path, extra_files = _gather_artifact_paths(
            uuid,
            brain_dir,
            conversations_dir,
            annotations_dir,
            presence_dir,
            include_db_artifacts=include_db_artifacts,
        )

        # Pure ghost SQLite subagent rows (no brain/, no .db, no .pb) are handled in the dedicated ghost pass below
        has_pb = os.path.isfile(os.path.join(conversations_dir, f'{uuid}.pb')) if conv_accessible else False
        if not brain_path and not db_exists and not has_pb:
            if sqlite_confirmed_subagent:
                continue
            if not extra_files:
                continue

        purge_summary_row = bool(
            summaries_accessible and uuid in indexed_uuids and (db_confirmed_subagent or sqlite_confirmed_subagent)
        )

        if not brain_path and not extra_files and not purge_summary_row:
            continue

        # Unified disk age check across brain/ + .db + non-empty .db-wal + annotations + presence
        # Strictly ignores .db-shm and 0-byte .db-wal per storage spec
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
                protected_recent_set.add(uuid)
                log(f"[{root_name}]   [Protected Recent] {uuid} was active recently ({(age_seconds / 3600):.1f}h ago < {args.min_age_hours}h), skipping.")
                continue

        sz = get_directory_size(brain_path) if brain_path else 0
        for fp in extra_files:
            try:
                sz += os.path.getsize(fp)
            except Exception:
                pass
            planned_extra_files.add(os.path.realpath(fp))

        db_count = sum(1 for fp in extra_files if os.path.dirname(fp) == conversations_dir)
        aux_count = len(extra_files) - db_count

        cleanup_plan.append({
            'uuid': uuid,
            'brain_path': brain_path,
            'extra_files': extra_files,
            'purge_summary_row': purge_summary_row,
            'bytes': sz,
            'db_count': db_count,
            'aux_count': aux_count,
        })

    # Detect pure ghost SQLite subagent rows (no brain/<uuid>, no conversations/<uuid>.db/.pb, not running, older than min_age_hours)
    ghost_plan = []
    if summaries_accessible and conv_accessible and not args.summoned_only:
        for cid, row_info in sorted(sqlite_subagent_rows.items()):
            if cid == current_lower or (session_lower and cid == session_lower):
                continue
            if session_lower and row_info.get('parent_id') != session_lower:
                continue
            if cid in running_uuids or row_info.get('is_running'):
                protected_running_set.add(cid)
                continue
            has_brain = os.path.isdir(os.path.join(brain_dir, cid))
            has_conv = cid in existing_conv_uuids
            if has_brain or has_conv:
                continue
            if min_age_seconds > 0:
                last_mod_ts = row_info.get('last_modified_ts')
                if last_mod_ts is not None and (now - last_mod_ts) < min_age_seconds:
                    protected_recent_set.add(cid)
                    log(f"[{root_name}]   [Protected Recent Ghost] {cid} SQLite timestamp is recent, skipping.")
                    continue
            ghost_plan.append(cid)

    # Detect expired orphan annotations/ & presence/ files (global mode only, unless --no-orphan-aux)
    orphan_aux_plan = []
    if is_global_mode and not args.no_orphan_aux and conv_accessible:
        orphan_aux_plan = _scan_orphan_aux_files(
            annotations_dir=annotations_dir,
            presence_dir=presence_dir,
            existing_conv_uuids=existing_conv_uuids,
            running_uuids=running_uuids,
            current_lower=current_lower,
            planned_extra_files=planned_extra_files,
            now=now,
            min_age_seconds=min_age_seconds,
        )

    res['protectedMain'] = len(protected_main_set)
    res['protectedRunning'] = len(protected_running_set)
    res['protectedRecent'] = len(protected_recent_set)

    planned_dirs = sum(1 for item in cleanup_plan if item['brain_path'])
    planned_conv_files = sum(item['db_count'] for item in cleanup_plan)
    planned_aux_files = sum(item['aux_count'] for item in cleanup_plan)
    planned_target_sqlite = sum(1 for item in cleanup_plan if item['purge_summary_row'])
    planned_ghost_sqlite = len(ghost_plan)
    planned_orphan_aux = len(orphan_aux_plan)
    planned_bytes = sum(item['bytes'] for item in cleanup_plan) + sum(o['bytes'] for o in orphan_aux_plan)

    log(
        f"[{root_name}] Targets: {len(cleanup_plan)} subagent(s) "
        f"[brain dirs: {planned_dirs}, conv files: {planned_conv_files}, aux files: {planned_aux_files}, "
        f"orphan aux: {planned_orphan_aux}, sqlite rows: {planned_target_sqlite}, ghost rows: {planned_ghost_sqlite}] "
        f"({planned_bytes / (1024 * 1024):.2f} MB)"
    )
    log(
        f"[{root_name}] Protected: {res['protectedMain']} main/indexed, "
        f"{res['protectedRunning']} running, {res['protectedRecent']} recent"
    )

    if args.dry_run:
        res['deletedTargets'] = len(cleanup_plan)
        res['deletedDirs'] = planned_dirs
        res['deletedConvFiles'] = planned_conv_files
        res['deletedAuxFiles'] = planned_aux_files
        res['deletedOrphanAuxFiles'] = planned_orphan_aux
        res['deletedSqliteRows'] = planned_target_sqlite + planned_ghost_sqlite
        res['deletedGhostSqliteRows'] = planned_ghost_sqlite
        res['freedBytes'] = planned_bytes
        res['deletedUuids'] = sorted({item['uuid'] for item in cleanup_plan} | set(ghost_plan))

        if not args.json and (cleanup_plan or ghost_plan or orphan_aux_plan):
            print(
                f"[Dry Run][{root_name}] {len(cleanup_plan)} target(s), {planned_ghost_sqlite} ghost row(s), "
                f"{planned_orphan_aux} orphan aux file(s) "
                f"(dirs={planned_dirs}, conv_files={planned_conv_files}, aux_files={planned_aux_files}, "
                f"sqlite_rows={planned_target_sqlite + planned_ghost_sqlite}, "
                f"protected_main={res['protectedMain']}, protected_running={res['protectedRunning']}, "
                f"protected_recent={res['protectedRecent']}, total={planned_bytes / (1024 * 1024):.2f} MB):"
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
            for gid in ghost_plan:
                print(f"  - {gid} [ghost_sqlite]")
            for orph in orphan_aux_plan:
                print(f"  - {orph['path']} [orphan_aux] ({orph['bytes']} B)")
        return res

    # Real execution
    deleted_targets = 0
    deleted_dirs = 0
    deleted_conv_files = 0
    deleted_aux_files = 0
    deleted_orphan_aux_files = 0
    freed_bytes = 0
    uuids_for_sqlite = []
    deleted_uuid_set = set()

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
                err_log(f"[{root_name}] [Error] Failed to remove brain/{uuid}: {e}")

        for fp in item['extra_files']:
            try:
                f_sz = os.path.getsize(fp) if os.path.exists(fp) else 0
                os.unlink(fp)
                if os.path.dirname(fp) == conversations_dir:
                    deleted_conv_files += 1
                else:
                    deleted_aux_files += 1
                target_freed += f_sz
            except FileNotFoundError:
                pass
            except Exception as e:
                target_ok = False
                err_log(f"[{root_name}] [Error] Failed to remove {fp}: {e}")

        if item['purge_summary_row'] and target_ok:
            uuids_for_sqlite.append(uuid)

        if target_freed > 0 or target_ok:
            deleted_targets += 1
            freed_bytes += target_freed
            deleted_uuid_set.add(uuid)
            log(f"[{root_name}] ✓ Removed: {uuid} ({target_freed / (1024 * 1024):.2f} MB)")

    # Clean expired orphan annotations/ & presence/ files
    for orph in orphan_aux_plan:
        fp = orph['path']
        try:
            f_sz = os.path.getsize(fp) if os.path.exists(fp) else 0
            os.unlink(fp)
            deleted_orphan_aux_files += 1
            freed_bytes += f_sz
            log(f"[{root_name}] ✓ Removed orphan aux: {fp}")
        except FileNotFoundError:
            pass
        except Exception as e:
            err_log(f"[{root_name}] [Error] Failed to remove orphan aux {fp}: {e}")

    # Purge SQLite rows ONLY for disk-cleaned subagent UUIDs and confirmed pure ghost rows
    deleted_target_sqlite_rows = 0
    deleted_ghost_sqlite_rows = 0
    if (uuids_for_sqlite or ghost_plan) and os.path.exists(summaries_db_path):
        conn = None
        try:
            conn = sqlite3.connect(summaries_db_path, timeout=10.0)
            cur = conn.cursor()

            if uuids_for_sqlite:
                placeholders = ','.join('?' for _ in uuids_for_sqlite)
                cur.execute(
                    f"DELETE FROM conversation_summaries WHERE conversation_id IN ({placeholders})",
                    uuids_for_sqlite,
                )
                deleted_target_sqlite_rows = (
                    cur.rowcount if cur.rowcount is not None and cur.rowcount >= 0 else len(uuids_for_sqlite)
                )
                try:
                    cur.execute(
                        f"DELETE FROM conversations_fts WHERE conversation_id IN ({placeholders})",
                        uuids_for_sqlite,
                    )
                except sqlite3.OperationalError:
                    pass

            if ghost_plan:
                placeholders = ','.join('?' for _ in ghost_plan)
                cur.execute(
                    f"DELETE FROM conversation_summaries WHERE conversation_id IN ({placeholders})",
                    ghost_plan,
                )
                deleted_ghost_sqlite_rows = (
                    cur.rowcount if cur.rowcount is not None and cur.rowcount >= 0 else len(ghost_plan)
                )
                try:
                    cur.execute(
                        f"DELETE FROM conversations_fts WHERE conversation_id IN ({placeholders})",
                        ghost_plan,
                    )
                except sqlite3.OperationalError:
                    pass
                deleted_uuid_set.update(ghost_plan)
                log(f"[{root_name}] ✓ Purged {deleted_ghost_sqlite_rows} ghost SQLite subagent row(s).")

            conn.commit()
        except Exception as e:
            err_log(f"[{root_name}] [Error] Failed to purge SQLite summary rows: {e}")
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    res['deletedTargets'] = deleted_targets
    res['deletedDirs'] = deleted_dirs
    res['deletedConvFiles'] = deleted_conv_files
    res['deletedAuxFiles'] = deleted_aux_files
    res['deletedOrphanAuxFiles'] = deleted_orphan_aux_files
    res['deletedSqliteRows'] = deleted_target_sqlite_rows + deleted_ghost_sqlite_rows
    res['deletedGhostSqliteRows'] = deleted_ghost_sqlite_rows
    res['freedBytes'] = freed_bytes
    res['deletedUuids'] = sorted(deleted_uuid_set)
    return res


def main():
    parser = argparse.ArgumentParser(
        description="Clean up orphaned subagents, ghost SQLite rows, and orphan aux files across IDE and CLI roots."
    )
    parser.add_argument("--antigravity-dir", default=get_antigravity_dir(), help="Primary Antigravity IDE root directory.")
    parser.add_argument("--cli-dir", default=get_cli_dir(), help="Antigravity CLI root directory.")
    parser.add_argument("--no-cli", action="store_true", help="Disable scanning and cleaning the CLI root directory.")
    parser.add_argument("--no-orphan-aux", action="store_true", help="Disable sweeping expired orphan annotations/ and presence/ files.")
    parser.add_argument("--json", action="store_true", help="Emit a single clean JSON summary object to stdout.")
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
    is_global_mode = not bool(session_lower)

    antigravity_dir = os.path.expanduser(args.antigravity_dir)
    cli_dir = os.path.expanduser(args.cli_dir)

    def log(msg):
        if not args.quiet and not args.json:
            print(msg)

    def err_log(msg):
        if args.json:
            print(msg, file=sys.stderr)
        else:
            print(msg)

    log("=== Antigravity Subagent Cleanup ===")
    if args.session:
        log(f"Session Scope : {args.session} (Isolated IDE Cleanup, Min Age: {args.min_age_hours}h)")
    else:
        log(f"Session Scope : All Sessions (Global IDE+CLI, Min Age: {args.min_age_hours}h)")
    if current_uuid:
        log(f"Excluding Self: {current_uuid}")
    log("-" * 50)

    ide_result = process_root(
        root_name='ide',
        root_dir=antigravity_dir,
        args=args,
        current_lower=current_lower,
        session_lower=session_lower,
        is_global_mode=is_global_mode,
        log=log,
        err_log=err_log,
    )

    same_root = os.path.realpath(antigravity_dir) == os.path.realpath(cli_dir)
    should_scan_cli = is_global_mode and (not args.no_cli) and (not same_root) and os.path.isdir(cli_dir)
    if should_scan_cli:
        log("-" * 50)
        cli_result = process_root(
            root_name='cli',
            root_dir=cli_dir,
            args=args,
            current_lower=current_lower,
            session_lower='',
            is_global_mode=True,
            log=log,
            err_log=err_log,
        )
    else:
        cli_result = _empty_root_result(cli_dir, enabled=False)

    combined_deleted_uuids = sorted(set(ide_result['deletedUuids']) | set(cli_result['deletedUuids']))
    summary = {
        'success': True,
        'dryRun': bool(args.dry_run),
        'minAgeHours': float(args.min_age_hours),
        'deletedTargets': ide_result['deletedTargets'] + cli_result['deletedTargets'],
        'deletedDirs': ide_result['deletedDirs'] + cli_result['deletedDirs'],
        'deletedConvFiles': ide_result['deletedConvFiles'] + cli_result['deletedConvFiles'],
        'deletedAuxFiles': ide_result['deletedAuxFiles'] + cli_result['deletedAuxFiles'],
        'deletedOrphanAuxFiles': ide_result['deletedOrphanAuxFiles'] + cli_result['deletedOrphanAuxFiles'],
        'deletedSqliteRows': ide_result['deletedSqliteRows'] + cli_result['deletedSqliteRows'],
        'deletedGhostSqliteRows': ide_result['deletedGhostSqliteRows'] + cli_result['deletedGhostSqliteRows'],
        'freedBytes': ide_result['freedBytes'] + cli_result['freedBytes'],
        'protectedMain': ide_result['protectedMain'] + cli_result['protectedMain'],
        'protectedRunning': ide_result['protectedRunning'] + cli_result['protectedRunning'],
        'protectedRecent': ide_result['protectedRecent'] + cli_result['protectedRecent'],
        'deletedUuids': combined_deleted_uuids,
        'roots': {
            'ide': ide_result,
            'cli': cli_result,
        },
    }

    if args.json:
        print(json.dumps(summary, ensure_ascii=False))
        return

    log("-" * 50)
    if args.dry_run:
        if summary['deletedTargets'] == 0 and summary['deletedGhostSqliteRows'] == 0 and summary['deletedOrphanAuxFiles'] == 0:
            log("No eligible orphaned subagent artifacts found on disk. Clean!")
        return

    if summary['deletedTargets'] == 0 and summary['deletedGhostSqliteRows'] == 0 and summary['deletedOrphanAuxFiles'] == 0:
        log("No eligible orphaned subagent artifacts found on disk. Clean!")
    else:
        log(
            f"Cleanup complete! Targets: {summary['deletedTargets']}, brain dirs: {summary['deletedDirs']}, "
            f"conv files: {summary['deletedConvFiles']}, aux files: {summary['deletedAuxFiles']}, "
            f"orphan aux: {summary['deletedOrphanAuxFiles']}, sqlite rows: {summary['deletedSqliteRows']} "
            f"(ghost: {summary['deletedGhostSqliteRows']}), "
            f"freed {summary['freedBytes'] / (1024 * 1024):.2f} MB."
        )


if __name__ == "__main__":
    main()
