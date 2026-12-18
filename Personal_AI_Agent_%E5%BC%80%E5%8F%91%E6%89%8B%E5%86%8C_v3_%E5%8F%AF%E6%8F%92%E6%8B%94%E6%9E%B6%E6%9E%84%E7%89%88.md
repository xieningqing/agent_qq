# Personal AI Agent Framework 开发手册 v3.0

## 可插拔插件式个人 Agent 平台

------------------------------------------------------------------------

# 1. 项目定位

本项目目标：

构建一个个人 AI Agent 平台。

不是简单 QQ 机器人，而是：

-   多入口 AI 助手
-   可插拔插件系统
-   MCP 能力扩展
-   Tool 调用系统
-   长期记忆
-   RAG 知识库
-   多模型支持

最终形态：

    用户

     |
     |-- QQ
     |-- Web
     |-- Desktop
     |-- API

            |

     TypeScript Agent Platform

            |

     Python AI Engine

            |

     Plugins / MCP / Tools

------------------------------------------------------------------------

# 2. 核心设计理念

## Plugin First

能力不是写死在 Agent 里面。

新增能力：

    安装插件

    ↓

    注册 Tool

    ↓

    Agent 自动获得能力

例如：

    browser-plugin

    email-plugin

    github-plugin

    calendar-plugin

    unity-plugin

Unity 只是一个普通插件，不属于核心。

------------------------------------------------------------------------

# 3. 总体架构

                        用户

                          |

            QQ / Web / Desktop / API

                          |

                  TypeScript Layer

            =========================

            Gateway

            Agent Runtime

            Plugin Manager

            Tool Registry

            MCP Manager

            Task Manager

            Permission System


                          |

                  Python AI Layer

            =========================

            LLM

            RAG

            Embedding

            AI Workflow


                          |

            =========================

            Plugins / MCP Servers

            Browser

            File

            Github

            Database

            Unity

            Custom Tools

------------------------------------------------------------------------

# 4. 技术分工

## TypeScript负责

定位：

> Agent操作系统层

负责：

-   QQ接入
-   Web接口
-   Agent运行调度
-   Plugin系统
-   Tool管理
-   MCP管理
-   任务系统
-   用户权限

技术：

    TypeScript

    Node.js

    NestJS

    MCP SDK

------------------------------------------------------------------------

## Python负责

定位：

> AI能力层

负责：

-   LLM调用
-   Agent推理
-   RAG
-   Embedding
-   文档处理
-   模型能力

技术：

    Python

    FastAPI

    LangChain

    LangGraph

    LlamaIndex

------------------------------------------------------------------------

# 5. QQ接入

架构：

    QQ

     |

    NapCatQQ

     |

    OneBot11

     |

    TypeScript Gateway

     |

    Agent Runtime

NapCat负责：

-   QQ登录
-   消息接收
-   消息发送
-   群事件

Agent负责：

-   理解需求
-   调用工具
-   生成回复

------------------------------------------------------------------------

# 6. 项目目录

    personal-agent


    ├── gateway-ts

    │   ├── qq

    │   ├── web

    │   └── api


    ├── agent-runtime

    │   ├── planner

    │   ├── executor

    │   ├── memory

    │   └── context


    ├── plugin-system

    │   ├── loader

    │   ├── registry

    │   └── lifecycle


    ├── plugins

    │   ├── browser

    │   ├── email

    │   ├── github

    │   ├── calendar

    │   └── custom


    ├── mcp

    │   ├── client

    │   └── servers


    ├── ai-service-python

    │   ├── llm

    │   ├── rag

    │   └── embedding


    └── database

------------------------------------------------------------------------

# 7. Agent Runtime

Agent不是模型。

模型负责：

    生成文字

Agent负责：

    理解任务

    ↓

    规划

    ↓

    选择工具

    ↓

    执行

    ↓

    观察结果

    ↓

    继续行动

    ↓

    返回结果

------------------------------------------------------------------------

# 8. Tool系统

Tool代表能力。

接口：

``` typescript
interface Tool {

 name:string;

 description:string;

 execute(params:any):Promise<any>;

}
```

例如：

    SearchTool

    EmailTool

    CalendarTool

    FileTool

    UnityTool

------------------------------------------------------------------------

# 9. Plugin系统

插件负责扩展能力。

接口：

``` typescript
interface Plugin {


 name:string;


 version:string;


 install(context):void;


 uninstall():void;


}
```

插件安装流程：

    扫描plugins目录

    ↓

    加载manifest

    ↓

    初始化插件

    ↓

    注册Tools

    ↓

    Agent获得能力

------------------------------------------------------------------------

# 10. Tool Registry

所有工具统一管理。

流程：

    Plugin

     |

    registerTool()

     |

    Tool Registry

     |

    Agent调用

------------------------------------------------------------------------

# 11. MCP系统

MCP用于连接外部能力。

结构：

    Agent

     |

    MCP Client

     |

    MCP Server

例如：

    filesystem MCP

    browser MCP

    github MCP

    database MCP

MCP能力注册到 Tool Registry。

------------------------------------------------------------------------

# 12. Python AI Service

通信：

    TypeScript

    HTTP / gRPC

    ↓

    Python FastAPI

负责：

## LLM

    GPT

    Claude

    DeepSeek

    Local Model

## RAG

流程：

    文件

    ↓

    Embedding

    ↓

    Vector Database

    ↓

    检索

    ↓

    LLM回答

------------------------------------------------------------------------

# 13. Memory系统

三层记忆：

## 短期记忆

Redis

保存：

-   当前聊天
-   当前任务

## 长期记忆

PostgreSQL

保存：

-   用户信息
-   历史任务
-   偏好

## 知识记忆

Qdrant

保存：

-   文档
-   代码
-   知识库

------------------------------------------------------------------------

# 14. 任务系统

支持：

    定时任务

    后台任务

    自动执行

    事件触发

例如：

    每天9点

    ↓

    获取AI新闻

    ↓

    总结

    ↓

    发送QQ

------------------------------------------------------------------------

# 15. 权限系统

不同工具需要权限。

例如：

普通：

    搜索

    查询资料

    聊天

高级：

    执行代码

    修改文件

    访问服务器

危险操作：

需要确认。

------------------------------------------------------------------------

# 16. 开发路线

## Phase 1

基础 Agent

完成：

    QQ

    ↓

    OneBot

    ↓

    TS Gateway

    ↓

    Python AI

    ↓

    LLM

------------------------------------------------------------------------

## Phase 2

插件化：

完成：

    Plugin System

    Tool Registry

    Memory

------------------------------------------------------------------------

## Phase 3

MCP生态：

加入：

    Browser MCP

    File MCP

    Github MCP

    Database MCP

------------------------------------------------------------------------

## Phase 4

个人 AI 操作系统：

加入：

    语音

    桌面控制

    自动任务

    多Agent

    插件市场

------------------------------------------------------------------------

# 17. 最终技术栈

  模块     技术
  -------- ----------------
  QQ       NapCatQQ
  协议     OneBot11
  平台层   TypeScript
  后端     NestJS
  AI层     Python
  Agent    LangGraph/自研
  RAG      LlamaIndex
  MCP      MCP SDK
  数据库   PostgreSQL
  缓存     Redis
  向量库   Qdrant
  部署     Docker

------------------------------------------------------------------------

# 总结

最终系统：

    TypeScript
    =
    Agent操作系统


    Python
    =
    AI大脑


    MCP
    =
    标准能力接口


    Plugin
    =
    无限扩展生态

目标：

打造一个属于自己的 Personal AI Agent Framework。
