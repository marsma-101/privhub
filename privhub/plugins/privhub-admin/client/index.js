/**
 * privhub-admin · client 端 — 用户管理（挂 admin slot，弹窗形态）
 *
 * 通过 window.PrivHub.api 调后端；根元素为 modal-mask，点击遮罩或「关闭」
 * 时 $emit('close')，由骨架关闭弹窗。
 *
 * @module privhub-admin/client
 */

const { api } = window.PrivHub
/* 模板里不能写裸 `window.`：Vue 运行时编译器把它解析成 `_ctx.window`（undefined），
 * 整个模板渲染抛错 → 用户管理白屏。骨架的全局对象在模块顶部取一次，模板只调方法。 */
const PrivHub = window.PrivHub

const UserAdmin = {
  name: 'user-admin',
  data() {
    return {
      adminUsers: [],
      adminAllProjects: [],
      editUser: null,
      resetPwdUser: null,
      resetPwdValue: '',
      /* 🟡项目级「新建用户」表单（管理员 + 系统管理员）。null = 关闭。 */
      createUser: null,
      createBusy: false,
    }
  },
  computed: {
    /** 只有系统管理员能分配「系统管理员」角色（服务端还会再校验一次）。 */
    canAssignSystem() {
      return !!(window.PrivHub && window.PrivHub.isSystemAdmin && window.PrivHub.isSystemAdmin())
    },
  },
  async mounted() {
    await this.load()
  },
  methods: {
    /* 角色中文名：骨架统一口径（新老角色值都认）。模板只调本方法，不直接碰 window。 */
    roleLabel(r) {
      return (PrivHub && PrivHub.roleLabel) ? PrivHub.roleLabel(r) : r
    },
    async load() {
      const r = await api('/privhub/api/admin/users')
      if (r.ok) { this.adminUsers = r.users; this.adminAllProjects = r.allProjects }
    },
    openEditUser(u) {
      const copy = JSON.parse(JSON.stringify(u))
      copy._origDisplayName = copy.displayName  // 用于判断是否触发了「文件夹同步改名」
      this.editUser = copy
    },
    toggleProject(p) {
      const i = this.editUser.projects.indexOf(p)
      if (i >= 0) this.editUser.projects.splice(i, 1)
      else this.editUser.projects.push(p)
    },
    async saveUser() {
      const r = await api('/privhub/api/admin/user-update', { method: 'POST', body: JSON.stringify(this.editUser) })
      if (r.ok) { this.editUser = null; await this.load() }
      else window.PrivHub.toast(r.error || '保存失败', 'error')
    },
    async deleteUser(u) {
      if (!confirm('确认删除用户 ' + u.username + ' ？')) return
      const r = await api('/privhub/api/admin/user-delete', { method: 'POST', body: JSON.stringify({ username: u.username }) })
      if (r.ok) await this.load()
      else window.PrivHub.toast(r.error || '删除失败', 'error')
    },
    openResetPwd(u) { this.resetPwdUser = u; this.resetPwdValue = '' },
    /* 新建用户（🟡项目级）：打开空白表单，角色默认「用户」。 */
    openCreateUser() {
      this.createUser = {
        username: '', password: '', displayName: '', role: 'user', projects: ['公共'],
      }
    },
    toggleCreateProject(p) {
      if (!this.createUser) return
      const i = this.createUser.projects.indexOf(p)
      if (i >= 0) this.createUser.projects.splice(i, 1)
      else this.createUser.projects.push(p)
    },
    async submitCreateUser() {
      if (!this.createUser || this.createBusy) return
      const f = this.createUser
      if (f.username.trim() === '') { window.PrivHub.toast('请填写用户名', 'error'); return }
      if (f.password.length < 6) { window.PrivHub.toast('密码至少6位', 'error'); return }
      if (f.displayName.trim() === '') { window.PrivHub.toast('请填写真实姓名（会建同名文件夹）', 'error'); return }
      this.createBusy = true
      const r = await api('/privhub/api/admin/users/create', {
        method: 'POST',
        body: JSON.stringify({
          username: f.username.trim(),
          password: f.password,
          displayName: f.displayName.trim(),
          role: f.role,
          projects: f.projects,
        }),
      })
      this.createBusy = false
      if (r.ok) {
        this.createUser = null
        window.PrivHub.toast('用户已创建')
        await this.load()
      } else {
        window.PrivHub.toast(r.error || '创建失败', 'error')
      }
    },
    async submitResetPwd() {
      const u = this.resetPwdUser
      if (!u) return
      if (this.resetPwdValue.length < 6) { window.PrivHub.toast('新密码至少6位', 'error'); return }
      const r = await api('/privhub/api/admin/user-reset-password', { method: 'POST', body: JSON.stringify({ username: u.username, newPassword: this.resetPwdValue }) })
      if (r.ok) { this.resetPwdUser = null; this.resetPwdValue = ''; window.PrivHub.toast('密码已重置'); await this.load() }
      else window.PrivHub.toast(r.error || '重置失败', 'error')
    },
  },
  template: `
    <div class="view-page">
      <div class="view-inner">
        <div style="display:flex;align-items:center;gap:12px">
          <h2 style="flex:1">👥 用户管理</h2>
          <!-- 🟡项目级：管理员 + 系统管理员可见（服务端再校验 admin.users） -->
          <button class="btn btn-primary" style="width:auto" @click="openCreateUser">＋ 创建用户</button>
        </div>
        <div class="modal-body">
          <table class="u-table">
            <thead><tr><th>用户名</th><th>显示名</th><th>角色</th><th>负责项目</th><th>操作</th></tr></thead>
            <tbody>
              <tr class="u-row" v-for="u in adminUsers" :key="u.username">
                <td>{{ u.username }}</td>
                <td>{{ u.displayName }}</td>
                <td>{{ roleLabel(u.role) }}</td>
                <td><span class="u-project-chip" v-for="p in u.projects" :key="p">{{ p }}</span></td>
                <td>
                  <button class="small-btn" @click="openEditUser(u)">编辑</button>
                  <button class="small-btn" @click="openResetPwd(u)">重置密码</button>
                  <button class="small-btn danger" @click="deleteUser(u)" v-if="u.username !== 'admin'">删除</button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div class="modal-foot">
          <button class="btn btn-ghost" @click="$emit('close')">关 闭</button>
        </div>
      </div>

      <!-- 编辑用户 -->
      <div v-if="editUser" class="modal-mask" @click.self="editUser = null">
        <div class="modal" style="width:420px">
          <h2>编辑用户：{{ editUser.username }}</h2>
          <div class="modal-body">
            <div class="field">
              <label>显示名</label>
              <input v-model="editUser.displayName" />
              <!-- 显示名与该用户的文件夹名联动：改名前必须让管理员知道文件夹会跟着改 -->
              <div class="field-hint" v-if="editUser.hasPersonalSpace && editUser.displayName.trim() !== editUser._origDisplayName" style="color:var(--warn)">
                ⚠ 该用户名下已有同名文件夹，改名会<b>同步把它改名</b>：<br />
                {{ editUser._origDisplayName }} → {{ editUser.displayName.trim() }}<br />
                文件不会丢失；旧文件夹名将被系统永久保留（不会给别人用）。
              </div>
              <div class="field-hint" v-else-if="editUser.hasPersonalSpace">
                该用户名下已有同名文件夹（仅其本人可见），名字与显示名保持一致。
              </div>
            </div>
            <div class="field">
              <label>角色</label>
              <select v-model="editUser.role" style="width:100%;padding:9px;border-radius:6px;border:1px solid var(--line);background:var(--bg);color:var(--text)">
                <option value="user">用户 — 只能动文件</option>
                <option value="admin">管理员 — 管数据文件与用户权限</option>
                <!-- 系统管理员选项只有系统管理员能分配（服务端另有校验，这里不给越权入口） -->
                <option v-if="canAssignSystem" value="system_admin">系统管理员 — 账号与系统本体</option>
              </select>
              <div class="field-hint">
                系统管理员：账号、角色、系统设置/更新/存储/审计/集成。<br />
                管理员：数据文件、用户与项目权限、内容治理（不含系统设置）。<br />
                用户：只能读写自己有权访问的项目文件。
              </div>
            </div>
            <div class="field">
              <label>负责的项目（勾选其可访问的项目）</label>
              <div style="display:flex;flex-wrap:wrap;gap:8px">
                <span v-for="p in adminAllProjects" :key="p" class="u-project-chip" style="cursor:pointer;padding:4px 10px" :style="editUser.projects.includes(p) ? 'background:var(--accent-soft-2, rgba(90,130,200,.25))' : ''" @click="toggleProject(p)">{{ p }}</span>
              </div>
            </div>
          </div>
          <div class="modal-foot">
            <button class="btn btn-ghost" @click="editUser = null">取 消</button>
            <button class="btn btn-primary" style="width:auto" @click="saveUser">保 存</button>
          </div>
        </div>
      </div>

      <!-- 新建用户（🟡项目级） -->
      <div v-if="createUser" class="modal-mask" @click.self="createUser = null">
        <div class="modal" style="width:460px">
          <h2>＋ 创建用户</h2>
          <div class="modal-body">
            <div class="field">
              <label>用户名（登录名，2~32 位字母数字下划线）</label>
              <input v-model="createUser.username" placeholder="例如 zhangsan" autocomplete="off" />
            </div>
            <div class="field">
              <label>初始密码（至少6位）</label>
              <input v-model="createUser.password" type="text" placeholder="创建后请告知本人" autocomplete="off" />
            </div>
            <div class="field">
              <label>真实姓名（会以此建一个同名文件夹）</label>
              <input v-model="createUser.displayName" placeholder="例如 张三" />
            </div>
            <div class="field">
              <label>角色</label>
              <select v-model="createUser.role" style="width:100%;padding:9px;border-radius:6px;border:1px solid var(--line);background:var(--bg);color:var(--text)">
                <option value="user">用户 — 只能动文件</option>
                <option value="admin">管理员 — 管数据文件与用户权限</option>
                <!-- 系统管理员选项只有系统管理员能分配（服务端另有校验） -->
                <option v-if="canAssignSystem" value="system_admin">系统管理员 — 账号与系统本体</option>
              </select>
            </div>
            <div class="field">
              <label>负责的项目（勾选其可访问的项目）</label>
              <div style="display:flex;flex-wrap:wrap;gap:8px">
                <span v-for="p in adminAllProjects" :key="p" class="u-project-chip" style="cursor:pointer;padding:4px 10px" :style="createUser.projects.includes(p) ? 'background:var(--accent-soft-2, rgba(90,130,200,.25))' : ''" @click="toggleCreateProject(p)">{{ p }}</span>
              </div>
            </div>
          </div>
          <div class="modal-foot">
            <button class="btn btn-ghost" @click="createUser = null">取 消</button>
            <button class="btn btn-primary" style="width:auto" :disabled="createBusy" @click="submitCreateUser">{{ createBusy ? '创建中…' : '创建' }}</button>
          </div>
        </div>
      </div>

      <!-- 重置密码 -->
      <div v-if="resetPwdUser" class="modal-mask" @click.self="resetPwdUser = null">
        <div class="modal" style="width:380px">
          <h2>🔑 重置密码：{{ resetPwdUser.username }}</h2>
          <div class="modal-body">
            <div class="field">
              <label>新密码（至少6位）</label>
              <input v-model="resetPwdValue" type="text" placeholder="输入新密码" />
            </div>
            <div style="font-size:12px;color:var(--muted)">
              重置后该用户的旧密码立即失效，原有登录会话将被强制退出。
            </div>
          </div>
          <div class="modal-foot">
            <button class="btn btn-ghost" @click="resetPwdUser = null">取 消</button>
            <button class="btn btn-primary" style="width:auto" @click="submitResetPwd">确认重置</button>
          </div>
        </div>
      </div>
    </div>
  `,
}

export default {
  id: 'privhub-admin',
  drawerWidth: 560,
  slots: {
    admin: UserAdmin,
  },
}
