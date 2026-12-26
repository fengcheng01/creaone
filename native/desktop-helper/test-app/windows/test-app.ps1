# Windows 隔离验收测试应用（零外部依赖 PowerShell WinForms），与 macOS DesktopTest.app 对齐：
# 包含：标题文本框、自动保存复选框、保存按钮、状态标签、密码框（secret-value）、
# 明细表格（表头 编号/金额/备注，3 行含前导零/小数/空值/重复行）与正文多行文本框。

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

[System.Windows.Forms.Application]::EnableVisualStyles()

$form = New-Object System.Windows.Forms.Form
$form.Text = 'DesktopTest'
$form.ClientSize = New-Object System.Drawing.Size(560, 440)
$form.StartPosition = 'CenterScreen'
$form.TopMost = $false

# 标题
$titleLabel = New-Object System.Windows.Forms.Label
$titleLabel.Text = '标题：'
$titleLabel.Location = New-Object System.Drawing.Point(16, 16)
$titleLabel.AutoSize = $true
$form.Controls.Add($titleLabel)

$titleBox = New-Object System.Windows.Forms.TextBox
$titleBox.Name = '标题'
$titleBox.AccessibleName = '标题'
$titleBox.Text = '未命名'
$titleBox.Location = New-Object System.Drawing.Point(80, 12)
$titleBox.Size = New-Object System.Drawing.Size(260, 24)
$form.Controls.Add($titleBox)

# 密码框（敏感控件）
$pwdLabel = New-Object System.Windows.Forms.Label
$pwdLabel.Text = '密码：'
$pwdLabel.Location = New-Object System.Drawing.Point(16, 50)
$pwdLabel.AutoSize = $true
$form.Controls.Add($pwdLabel)

$pwdBox = New-Object System.Windows.Forms.TextBox
$pwdBox.Name = '密码'
$pwdBox.AccessibleName = '密码'
$pwdBox.Text = 'secret-value'
$pwdBox.UseSystemPasswordChar = $true
$pwdBox.Location = New-Object System.Drawing.Point(80, 46)
$pwdBox.Size = New-Object System.Drawing.Size(260, 24)
$form.Controls.Add($pwdBox)

# 自动保存复选框
$autoSave = New-Object System.Windows.Forms.CheckBox
$autoSave.Name = '自动保存'
$autoSave.Text = '自动保存'
$autoSave.AccessibleName = '自动保存'
$autoSave.Location = New-Object System.Drawing.Point(16, 82)
$autoSave.AutoSize = $true
$form.Controls.Add($autoSave)

# 保存按钮与状态
$saveCount = 0
$statusLabel = New-Object System.Windows.Forms.Label
$statusLabel.Name = '状态'
$statusLabel.AccessibleName = '状态'
$statusLabel.Text = '未保存'
$statusLabel.Location = New-Object System.Drawing.Point(120, 114)
$statusLabel.AutoSize = $true
$form.Controls.Add($statusLabel)

$saveButton = New-Object System.Windows.Forms.Button
$saveButton.Name = '保存'
$saveButton.Text = '保存'
$saveButton.AccessibleName = '保存'
$saveButton.Location = New-Object System.Drawing.Point(16, 108)
$saveButton.Size = New-Object System.Drawing.Size(88, 28)
$saveButton.Add_Click({
  $script:saveCount += 1
  $statusLabel.Text = "已保存 $script:saveCount 次"
})
$form.Controls.Add($saveButton)
$script:pageIndex = 0
$pageLabel = New-Object System.Windows.Forms.Label
$pageLabel.Name = '当前页面'
$pageLabel.AccessibleName = '当前页面'
$pageLabel.Text = '页面：表单页'
$pageLabel.Location = New-Object System.Drawing.Point(344, 114)
$pageLabel.AutoSize = $true
$form.Controls.Add($pageLabel)

$switchPageBtn = New-Object System.Windows.Forms.Button
$switchPageBtn.Name = '切换页面'
$switchPageBtn.Text = '切换页面'
$switchPageBtn.AccessibleName = '切换页面'
$switchPageBtn.Location = New-Object System.Drawing.Point(244, 108)
$switchPageBtn.Size = New-Object System.Drawing.Size(92, 28)
$switchPageBtn.Add_Click({
  $script:pageIndex = 1 - $script:pageIndex
  $pageLabel.Text = if ($script:pageIndex -eq 0) { '页面：表单页' } else { '页面：详情页' }
})
$form.Controls.Add($switchPageBtn)

# 明细表格
$grid = New-Object System.Windows.Forms.DataGridView
$grid.Name = '明细'
$grid.AccessibleName = '明细'
$grid.Location = New-Object System.Drawing.Point(16, 150)
$grid.Size = New-Object System.Drawing.Size(528, 130)
$grid.AllowUserToAddRows = $false
$grid.ReadOnly = $true
$grid.RowHeadersVisible = $false
$grid.Columns.Add('colId', '编号') | Out-Null
$grid.Columns.Add('colAmount', '金额') | Out-Null
$grid.Columns.Add('colNote', '备注') | Out-Null
$grid.Rows.Add('007', '12.50', '') | Out-Null
$grid.Rows.Add('008', '3.10', '重复') | Out-Null
$grid.Rows.Add('009', '3.10', '重复') | Out-Null
$form.Controls.Add($grid)

# 正文
$bodyBox = New-Object System.Windows.Forms.TextBox
$bodyBox.Name = '正文'
$bodyBox.AccessibleName = '正文'
$bodyBox.Multiline = $true
$bodyBox.Text = "第一段正文。`r`n第二段正文。"
$bodyBox.Location = New-Object System.Drawing.Point(16, 294)
$bodyBox.Size = New-Object System.Drawing.Size(528, 126)
$form.Controls.Add($bodyBox)

[System.Windows.Forms.Application]::Run($form)
